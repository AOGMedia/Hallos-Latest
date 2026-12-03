/**
 * Refunds, end to end, through the admin API and the local fake gateways.
 *
 * The rules checked here ("the money leaves where it entered"):
 *  - the buyer is refunded through the gateway that took the payment, with the
 *    key of the mode it was paid in (live or test);
 *  - whatever the sale put into wallets is taken back, and access ends;
 *  - a payment can't be refunded twice;
 *  - if the gateway says no, nothing changes; if it doesn't answer, the refund
 *    stays open and "Check again" finishes it without refunding twice;
 *  - wallets never go below zero: if earnings were already withdrawn, staff
 *    must accept that Hallos covers the difference, and it's recorded.
 */
const { config } = require('./helpers/config');
const { api, makeUser, makeStaff, makeVideo, balance, ledger, hasAccess, query, closeDb } = require('./helpers/client');
const { startFakeGateways, stopFakeGateways, resetFakeGateways, calls, behaviour, reference, paystackWebhook, stripeWebhook, deliver } = require('./helpers/fakeGateways');

let refunder; // staff with payments.view + payments.refund

beforeAll(async () => {
  await startFakeGateways();
  refunder = await makeStaff(['payments.view', 'payments.refund'], { firstname: 'Refunds' });
});
afterAll(async () => {
  await stopFakeGateways();
  await closeDb();
});
beforeEach(resetFakeGateways);

/** A completed sale of a new video, confirmed by a signed webhook. */
async function sale({ gateway = 'paystack', mode = 'live', price } = {}) {
  const currency = gateway === 'stripe' ? 'USD' : 'NGN';
  const amount = price ?? (gateway === 'stripe' ? 20 : 4000);
  const creator = await makeUser({ role: 'creator', firstname: 'Creator' });
  const buyer = await makeUser({ firstname: 'Buyer' });
  const video = await makeVideo(creator, { price: amount, currency });
  const metadata = { userId: String(buyer.id), contentType: 'video', contentId: video.id };
  let ref;
  if (gateway === 'stripe') {
    ref = `cs_${mode}_${reference('s')}`;
    expect((await deliver('stripe', stripeWebhook({ sessionId: ref, amountDollars: amount, metadata, mode }))).status).toBe(200);
  } else {
    ref = reference(mode === 'test' ? 'pstest' : 'ps');
    expect((await deliver('paystack', paystackWebhook({ reference: ref, amountNaira: amount, metadata, mode }))).status).toBe(200);
  }
  const { rows } = await query('SELECT id::text AS id FROM purchases WHERE payment_reference = $1', [ref]);
  expect(rows).toHaveLength(1);
  resetFakeGateways(); // only count what the refund sends
  return { creator, buyer, video, ref, purchaseId: rows[0].id, amount, currency };
}

const refund = (purchaseId, body = {}) =>
  api('POST', `/api/admin/payments/purchase/${purchaseId}/refund`, {
    token: refunder.token,
    body: { reason: 'Integration test refund', ...body },
  });

const sentRefunds = (gateway) => calls.filter((c) => c.gateway === gateway && c.method === 'POST' && /\/refunds?$/.test(c.path));

test('a Paystack refund goes back through Paystack, takes back the earnings and ends access', async () => {
  const s = await sale();
  expect(await balance(s.creator.id, 'NGN')).toBe(4000);

  const preview = await api('GET', `/api/admin/payments/purchase/${s.purchaseId}/refund-preview`, { token: refunder.token });
  expect(preview.status).toBe(200);
  expect(preview.body.data).toMatchObject({ blockedReason: null, totals: { credited: 4000, recover: 4000, shortfall: 0 } });

  const res = await refund(s.purchaseId);
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ status: 'completed', gateway: 'paystack', unrecovered: 0 });

  const sent = sentRefunds('paystack');
  expect(sent).toHaveLength(1);
  expect(sent[0].body.transaction).toBe(s.ref);
  expect(sent[0].key).toBe(config.keys.paystackLive);

  expect(await balance(s.creator.id, 'NGN')).toBe(0);
  expect((await ledger(s.creator.id, 'NGN')).map((r) => [r.type, r.amount])).toEqual([['credit', 4000], ['debit', 4000]]);
  expect(await hasAccess(s.buyer, s.video)).toBe(false);
});

test('a payment cannot be refunded twice', async () => {
  const s = await sale();
  expect((await refund(s.purchaseId)).status).toBe(200);
  const again = await refund(s.purchaseId);
  expect(again.status).toBe(409);
  expect(sentRefunds('paystack')).toHaveLength(1);
  expect(await balance(s.creator.id, 'NGN')).toBe(0);
});

test('a refund needs a reason', async () => {
  const s = await sale();
  const res = await refund(s.purchaseId, { reason: 'no' });
  expect(res.status).toBe(400);
  expect(calls).toHaveLength(0);
  expect(await balance(s.creator.id, 'NGN')).toBe(4000);
});

test('a test payment is refunded with the test key', async () => {
  const s = await sale({ mode: 'test' });
  expect(await balance(s.creator.id, 'NGN')).toBe(0); // test money never credited

  const res = await refund(s.purchaseId);
  expect(res.status).toBe(200);
  expect(res.body.data.status).toBe('completed');
  const sent = sentRefunds('paystack');
  expect(sent).toHaveLength(1);
  expect(sent[0].key).toBe(config.keys.paystackTest);
  expect(await balance(s.creator.id, 'NGN')).toBe(0);
});

test('if the gateway says no, nothing changes, and it can be tried again', async () => {
  const s = await sale();
  behaviour.paystackRefund = 'refuse';

  const res = await refund(s.purchaseId);
  expect(res.status).toBe(200);
  expect(res.body.data.status).toBe('failed');
  expect(await balance(s.creator.id, 'NGN')).toBe(4000);
  expect(await hasAccess(s.buyer, s.video)).toBe(true);

  behaviour.paystackRefund = 'accept';
  const retry = await refund(s.purchaseId);
  expect(retry.status).toBe(200);
  expect(retry.body.data.status).toBe('completed');
  expect(await balance(s.creator.id, 'NGN')).toBe(0);
});

test('if the gateway does not answer, the refund stays open and "Check again" finishes it once', async () => {
  const s = await sale();
  behaviour.paystackRefund = 'down';

  const res = await refund(s.purchaseId);
  expect(res.status).toBe(200);
  expect(res.body.data.status).toBe('processing');
  expect(await balance(s.creator.id, 'NGN')).toBe(4000);

  // Starting a second refund meanwhile is refused.
  expect((await refund(s.purchaseId)).status).toBe(409);

  behaviour.paystackRefund = 'accept';
  const check = await api('POST', `/api/admin/payments/refunds/${res.body.data.id}/check`, { token: refunder.token });
  expect(check.status).toBe(200);
  expect(check.body.data.status).toBe('completed');
  expect(await balance(s.creator.id, 'NGN')).toBe(0);

  // Checking again after it's done doesn't refund again.
  const before = sentRefunds('paystack').length;
  expect((await api('POST', `/api/admin/payments/refunds/${res.body.data.id}/check`, { token: refunder.token })).status).toBe(200);
  expect(sentRefunds('paystack').length).toBe(before);
  expect(await balance(s.creator.id, 'NGN')).toBe(0);
});

test('if earnings were already withdrawn, staff must accept the shortfall; the wallet never goes below zero', async () => {
  const s = await sale();
  // The creator withdrew 3,000 of the 4,000.
  await query("UPDATE wallet_accounts SET balance_available = 100000 WHERE user_id = $1 AND currency = 'NGN'", [s.creator.id]);

  const refused = await refund(s.purchaseId);
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('SHORTFALL_NOT_ACCEPTED');
  expect(calls).toHaveLength(0); // nothing sent to the gateway

  const res = await refund(s.purchaseId, { acceptShortfall: true });
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ status: 'completed', unrecovered: 3000 });
  expect(await balance(s.creator.id, 'NGN')).toBe(0);
});

test('a Stripe refund goes back through Stripe with the live key', async () => {
  const s = await sale({ gateway: 'stripe' });
  expect(await balance(s.creator.id, 'USD')).toBe(20);

  const res = await refund(s.purchaseId);
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ status: 'completed', gateway: 'stripe' });

  const sent = sentRefunds('stripe');
  expect(sent).toHaveLength(1);
  expect(sent[0].body.payment_intent).toBe(`pi_for_${s.ref}`);
  expect(sent[0].key).toBe(config.keys.stripeLive);
  expect(await balance(s.creator.id, 'USD')).toBe(0);
  expect(await hasAccess(s.buyer, s.video)).toBe(false);
});

test('staff without the refund permission cannot refund', async () => {
  const s = await sale();
  const viewerStaff = await makeStaff(['payments.view']);
  const res = await api('POST', `/api/admin/payments/purchase/${s.purchaseId}/refund`, { token: viewerStaff.token, body: { reason: 'Not allowed to do this' } });
  expect(res.status).toBe(403);
  expect(calls).toHaveLength(0);
  expect(await balance(s.creator.id, 'NGN')).toBe(4000);
});
