/**
 * Payments, end to end: a gateway confirms a payment (a signed webhook) and the
 * server unlocks the item and pays the creator. Uses the local fake gateways;
 * nothing reaches Paystack or Stripe.
 *
 * The rules checked here:
 *  - a confirmed payment unlocks the item and credits the creator once, even
 *    if the gateway sends the confirmation again;
 *  - an unsigned or wrongly signed webhook changes nothing;
 *  - test payments unlock the item but never credit anyone (no wallet money);
 *  - live top-ups credit the wallet; test top-ups don't.
 */
const { api, makeUser, makeVideo, balance, ledger, hasAccess, query, closeDb } = require('./helpers/client');
const { startFakeGateways, stopFakeGateways, resetFakeGateways, reference, paystackWebhook, stripeWebhook, deliver } = require('./helpers/fakeGateways');

beforeAll(startFakeGateways);
afterAll(async () => {
  await stopFakeGateways();
  await closeDb();
});
beforeEach(resetFakeGateways);

const videoSale = (buyer, video) => ({ userId: String(buyer.id), contentType: 'video', contentId: video.id });

describe('Paystack (NGN)', () => {
  test('a confirmed payment unlocks the video and credits the creator once', async () => {
    const creator = await makeUser({ role: 'creator', firstname: 'Creator' });
    const buyer = await makeUser({ firstname: 'Buyer' });
    const video = await makeVideo(creator, { price: 5000, currency: 'NGN' });
    expect(await hasAccess(buyer, video)).toBe(false);

    const ref = reference('ps');
    const webhook = paystackWebhook({ reference: ref, amountNaira: 5000, metadata: videoSale(buyer, video) });
    expect((await deliver('paystack', webhook)).status).toBe(200);

    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'NGN')).toBe(5000);

    // Paystack retries webhooks: the same confirmation again must not pay twice.
    expect((await deliver('paystack', webhook)).status).toBe(200);
    expect(await balance(creator.id, 'NGN')).toBe(5000);
    const { rows } = await query('SELECT COUNT(*)::int AS n FROM purchases WHERE payment_reference = $1', [ref]);
    expect(rows[0].n).toBe(1);
    expect(await ledger(creator.id, 'NGN')).toEqual([{ type: 'credit', amount: 5000, reference: ref, status: 'completed' }]);
  });

  test('a webhook with a bad signature changes nothing', async () => {
    const creator = await makeUser({ role: 'creator' });
    const buyer = await makeUser();
    const video = await makeVideo(creator, { price: 2000 });
    const webhook = paystackWebhook({ reference: reference('forged'), amountNaira: 2000, metadata: videoSale(buyer, video) });

    const forged = { ...webhook, headers: { ...webhook.headers, 'x-paystack-signature': 'f'.repeat(128) } };
    expect((await deliver('paystack', forged)).status).toBe(400);
    const unsigned = { ...webhook, headers: { 'Content-Type': 'application/json' } };
    expect((await deliver('paystack', unsigned)).status).toBe(400);

    expect(await hasAccess(buyer, video)).toBe(false);
    expect(await balance(creator.id, 'NGN')).toBe(0);
  });

  test('a test payment unlocks the video but never credits the creator', async () => {
    const creator = await makeUser({ role: 'creator' });
    const buyer = await makeUser();
    const video = await makeVideo(creator, { price: 3000 });
    const ref = reference('pstest');

    expect((await deliver('paystack', paystackWebhook({ reference: ref, amountNaira: 3000, metadata: videoSale(buyer, video), mode: 'test' }))).status).toBe(200);

    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'NGN')).toBe(0);
    expect(await ledger(creator.id, 'NGN')).toEqual([]);
  });

  test('a live top-up credits the wallet; a test top-up does not', async () => {
    const person = await makeUser();
    const live = reference('topup');
    expect((await deliver('paystack', paystackWebhook({ reference: live, amountNaira: 1500, metadata: { type: 'wallet_topup', userId: String(person.id) } }))).status).toBe(200);
    expect(await balance(person.id, 'NGN')).toBe(1500);

    const test = reference('topuptest');
    expect((await deliver('paystack', paystackWebhook({ reference: test, amountNaira: 9000, metadata: { type: 'wallet_topup', userId: String(person.id) }, mode: 'test' }))).status).toBe(200);
    expect(await balance(person.id, 'NGN')).toBe(1500);

    const { rows } = await query('SELECT kind FROM test_payments WHERE reference = $1', [test]);
    expect(rows).toEqual([{ kind: 'topup' }]);
  });
});

describe('Stripe (USD)', () => {
  test('a confirmed payment unlocks the video and credits the creator once', async () => {
    const creator = await makeUser({ role: 'creator' });
    const buyer = await makeUser();
    const video = await makeVideo(creator, { price: 25, currency: 'USD' });
    const sessionId = `cs_live_${reference('s')}`;
    const webhook = stripeWebhook({ sessionId, amountDollars: 25, metadata: videoSale(buyer, video) });

    expect((await deliver('stripe', webhook)).status).toBe(200);
    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'USD')).toBe(25);

    expect((await deliver('stripe', stripeWebhook({ sessionId, amountDollars: 25, metadata: videoSale(buyer, video) }))).status).toBe(200);
    expect(await balance(creator.id, 'USD')).toBe(25);
  });

  test('a webhook with a bad signature changes nothing', async () => {
    const creator = await makeUser({ role: 'creator' });
    const buyer = await makeUser();
    const video = await makeVideo(creator, { price: 10, currency: 'USD' });
    const webhook = stripeWebhook({ sessionId: `cs_live_${reference('f')}`, amountDollars: 10, metadata: videoSale(buyer, video) });
    const forged = { ...webhook, headers: { ...webhook.headers, 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` } };

    expect((await deliver('stripe', forged)).status).toBe(400);
    expect(await hasAccess(buyer, video)).toBe(false);
    expect(await balance(creator.id, 'USD')).toBe(0);
  });

  test('a test payment unlocks the video but never credits the creator', async () => {
    const creator = await makeUser({ role: 'creator' });
    const buyer = await makeUser();
    const video = await makeVideo(creator, { price: 12, currency: 'USD' });
    const webhook = stripeWebhook({ sessionId: `cs_test_${reference('t')}`, amountDollars: 12, metadata: videoSale(buyer, video), mode: 'test' });

    expect((await deliver('stripe', webhook)).status).toBe(200);
    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'USD')).toBe(0);
  });
});

test('nobody can credit a wallet directly except a super admin', async () => {
  const person = await makeUser();
  const res = await api('POST', '/api/wallet/credit', {
    token: person.token,
    body: { userId: person.id, currency: 'NGN', amount: 1000000, reference: reference('mint') },
  });
  expect([401, 403]).toContain(res.status);
  expect(await balance(person.id, 'NGN')).toBe(0);
});
