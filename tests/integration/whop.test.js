/**
 * Whop, end to end: the real server, the throwaway database and a local fake
 * Whop (helpers/fakeGateways.js). Nothing reaches Whop.
 *
 * The rules checked here:
 *  - Whop serves a currency only when a super admin switches it on, with a
 *    reason, and only if Whop answers; switching back is instant.
 *  - The buyer pays the price plus the Whop fee; the creator is credited the price.
 *  - A payment settles exactly once, whichever arrives first (webhook, return
 *    page, reconciler), and duplicates or replays change nothing.
 *  - Only a signed, fresh webhook is accepted; the payment is always re-read from
 *    Whop; a payment for the wrong amount, or someone else's payment, unlocks nothing.
 *  - Sandbox (test) payments unlock but never credit anyone.
 *  - Refunds go back through Whop; failover moves checkouts when Whop is down.
 */
const { config } = require('./helpers/config');
const { api, makeUser, getSuperAdmin, makeStaff, makeVideo, balance, ledger, hasAccess, query, closeDb } = require('./helpers/client');
const {
  startFakeGateways,
  stopFakeGateways,
  resetFakeGateways,
  calls,
  behaviour,
  whopWebhook,
  whopPay,
  whopCheckoutFor,
  whopPayoutsList,
  setWhopPayout,
  deliver,
} = require('./helpers/fakeGateways');

let root;

const select = (key, value, note = 'Integration test') =>
  api('PUT', `/api/admin/payments/selection/${key}`, { token: root.token, body: { value, note } });

async function useWhop(keys) {
  for (const key of keys) {
    const res = await select(key, 'whop');
    if (res.status !== 200) throw new Error(`Couldn’t switch ${key} to Whop (${res.status}): ${res.text}`);
  }
}

async function resetSelection() {
  await select('checkout_ngn', 'paystack');
  await select('checkout_usd', 'stripe');
  await select('withdrawal_ngn', 'paystack');
  await select('failover', 'off');
}

beforeAll(async () => {
  await startFakeGateways();
  root = await getSuperAdmin();
});
afterAll(async () => {
  await resetSelection();
  await stopFakeGateways();
  await closeDb();
});
beforeEach(resetFakeGateways);

// The app sends a UUID per checkout click; the server requires that format.
const idem = () => require('crypto').randomUUID();

/** Opens a Whop checkout for a new video. */
async function openPurchase({ price = 10000, currency = 'NGN', key = idem(), buyer, creator } = {}) {
  creator = creator || (await makeUser({ role: 'creator', firstname: 'WhopCreator' }));
  buyer = buyer || (await makeUser({ firstname: 'WhopBuyer' }));
  const video = await makeVideo(creator, { price, currency });
  const res = await api('POST', '/api/payments/initialize', {
    token: buyer.token,
    headers: { 'Idempotency-Key': key },
    body: { contentType: 'video', contentId: video.id, currency },
  });
  return { res, creator, buyer, video, key, data: res.body?.data };
}

const paidWebhook = (paymentId, reference, extra = {}) =>
  whopWebhook({ type: 'payment.succeeded', data: { id: paymentId, metadata: { reference } }, ...extra });

const attemptOf = async (reference) => (await query('SELECT * FROM payment_attempts WHERE reference = $1', [reference])).rows[0];
const verify = (buyer, reference, query = '') =>
  api('POST', `/api/payments/verify/${reference}?currency=NGN${query}`, { token: buyer.token, headers: { 'Idempotency-Key': idem() } });

describe('switching gateways (super admin)', () => {
  afterAll(resetSelection);

  test('defaults are Paystack and Stripe; only a super admin can switch, and must say why', async () => {
    const settings = await api('GET', '/api/admin/payments/selection', { token: root.token });
    expect(settings.status).toBe(200);
    const values = Object.fromEntries(settings.body.data.selections.map((s) => [s.key, s.value]));
    expect(values).toMatchObject({ checkout_ngn: 'paystack', checkout_usd: 'stripe', withdrawal_ngn: 'paystack', failover: 'off' });
    expect(settings.body.data.whop.live).toMatchObject({ configured: true, canCharge: true });

    const staff = await makeStaff(['payments.view', 'payments.refund']);
    const denied = await api('PUT', '/api/admin/payments/selection/checkout_ngn', { token: staff.token, body: { value: 'whop', note: 'x' } });
    expect(denied.status).toBe(403);

    const noReason = await api('PUT', '/api/admin/payments/selection/checkout_ngn', { token: root.token, body: { value: 'whop' } });
    expect(noReason.status).toBe(400);
    const nonsense = await select('checkout_ngn', 'stripe');
    expect(nonsense.status).toBe(400);
  });

  test('switching checks Whop answers first, and is recorded', async () => {
    const res = await select('checkout_ngn', 'whop', 'Trying Whop for naira');
    expect(res.status).toBe(200);
    const testCall = calls.find((c) => c.gateway === 'whop' && c.method === 'GET' && c.path === '/whop/payments');
    expect(testCall).toMatchObject({ key: config.keys.whopLive, query: { account_id: config.keys.whopAccountLive } });
    expect(res.body.data.changes[0]).toMatchObject({ key: 'checkout_ngn', from: 'paystack', to: 'whop', note: 'Trying Whop for naira' });

    const configRes = await api('GET', '/api/payments/config');
    expect(configRes.body.gatewayMapping).toEqual({ NGN: 'whop', USD: 'stripe' });
    expect(configRes.body.buyerFees.NGN).toEqual({ percent: 3.9, fixed: 500 });
  });
});

describe('buying with Whop (NGN)', () => {
  beforeAll(() => useWhop(['checkout_ngn']));
  afterAll(resetSelection);

  test('checkout charges price + fee; the webhook unlocks once and credits the creator the price', async () => {
    const { res, creator, buyer, video, key, data } = await openPurchase({ price: 10000 });
    expect(res.status).toBe(200);
    expect(res.body.gateway).toBe('whop');
    expect(data).toMatchObject({ gateway: 'whop', environment: 'production', checkoutConfigurationId: expect.stringMatching(/^ch_/) });
    expect(data.authorizationUrl).toMatch(/^https:\/\/whop\.fake\/checkout\//);
    const expectedTotal = Math.ceil((1000000 + 50000) / 0.961) / 100;
    expect(data.pricing).toEqual({ amount: 10000, buyerFee: Math.round((expectedTotal - 10000) * 100) / 100, total: expectedTotal });

    const checkout = whopCheckoutFor(data.reference);
    expect(checkout.body).toMatchObject({
      account_id: config.keys.whopAccountLive,
      variant: { billing_type: 'one_time', currency: 'ngn', initial_price: expectedTotal },
      metadata: { reference: data.reference, kind: 'purchase', userId: String(buyer.id) },
    });
    expect(checkout.body.redirect_url).toContain(`gateway=whop&reference=${data.reference}`);
    expect(checkout.idempotencyKey).toMatch(/^hallos-checkout-/);

    // The same click again: the same checkout, not a second one.
    const again = await api('POST', '/api/payments/initialize', { token: buyer.token, headers: { 'Idempotency-Key': key }, body: { contentType: 'video', contentId: video.id, currency: 'NGN' } });
    expect(again.body.data.reference).toBe(data.reference);
    expect(calls.filter((c) => c.gateway === 'whop' && c.path === '/whop/checkout_configurations')).toHaveLength(1);

    // Not paid yet: the return page is told to wait.
    const early = await verify(buyer, data.reference);
    expect(early.status).toBe(202);
    expect(early.body).toMatchObject({ pending: true, gateway: 'whop' });
    expect(await hasAccess(buyer, video)).toBe(false);

    const paymentId = whopPay(checkout.id);
    const hook = paidWebhook(paymentId, data.reference);
    expect((await deliver('whop', hook)).status).toBe(200);

    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'NGN')).toBe(10000); // the price, never the buyer's fee
    expect(await attemptOf(data.reference)).toMatchObject({ status: 'succeeded', settled_via: 'webhook', provider_payment_id: paymentId });

    // Whop retries (same delivery) and re-sends (new delivery): neither pays twice.
    expect((await deliver('whop', hook)).status).toBe(200);
    expect((await deliver('whop', paidWebhook(paymentId, data.reference))).status).toBe(200);
    expect(await balance(creator.id, 'NGN')).toBe(10000);
    expect(await ledger(creator.id, 'NGN')).toEqual([{ type: 'credit', amount: 10000, reference: data.reference, status: 'completed' }]);
    const { rows } = await query("SELECT payment_gateway::text AS gateway, amount FROM purchases WHERE payment_reference = $1", [data.reference]);
    expect(rows).toEqual([{ gateway: 'whop', amount: '10000.00' }]);

    const after = await verify(buyer, data.reference);
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ success: true, alreadyProcessed: true, gateway: 'whop' });
  });

  test('coming back before the webhook settles it; the webhook then changes nothing', async () => {
    const { creator, buyer, video, data } = await openPurchase({ price: 5000 });
    const paymentId = whopPay(whopCheckoutFor(data.reference).id);

    const back = await verify(buyer, data.reference, `&payment=${paymentId}&status=succeeded`);
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ success: true, alreadyProcessed: false });
    expect(await hasAccess(buyer, video)).toBe(true);
    expect((await attemptOf(data.reference)).settled_via).toBe('verify');

    expect((await deliver('whop', paidWebhook(paymentId, data.reference))).status).toBe(200);
    expect(await balance(creator.id, 'NGN')).toBe(5000);
  });

  test('a webhook and the return page at the same moment settle once', async () => {
    const { creator, buyer, data } = await openPurchase({ price: 7000 });
    const paymentId = whopPay(whopCheckoutFor(data.reference).id);
    await Promise.all([
      deliver('whop', paidWebhook(paymentId, data.reference)),
      verify(buyer, data.reference, `&payment=${paymentId}`),
      deliver('whop', paidWebhook(paymentId, data.reference)),
      verify(buyer, data.reference, `&payment=${paymentId}`),
    ]);
    expect(await balance(creator.id, 'NGN')).toBe(7000);
    const { rows } = await query('SELECT COUNT(*)::int AS n FROM purchases WHERE payment_reference = $1', [data.reference]);
    expect(rows[0].n).toBe(1);
  });

  test('a payment for less than the total unlocks nothing and is flagged', async () => {
    const { creator, buyer, video, data } = await openPurchase({ price: 8000 });
    const paymentId = whopPay(whopCheckoutFor(data.reference).id, { amountMinor: 800000 }); // the price without the fee
    expect((await deliver('whop', paidWebhook(paymentId, data.reference))).status).toBe(200);
    expect(await hasAccess(buyer, video)).toBe(false);
    expect(await balance(creator.id, 'NGN')).toBe(0);
    expect(await attemptOf(data.reference)).toMatchObject({ status: 'amount_mismatch', failure_code: 'amount_mismatch' });
    expect((await verify(buyer, data.reference)).status).toBe(400);
  });

  test('someone else’s payment id can’t unlock this checkout', async () => {
    const first = await openPurchase({ price: 3000 });
    const second = await openPurchase({ price: 3000 });
    const otherPayment = whopPay(whopCheckoutFor(first.data.reference).id);
    const res = await verify(second.buyer, second.data.reference, `&payment=${otherPayment}`);
    expect(res.status).toBe(202);
    expect(await hasAccess(second.buyer, second.video)).toBe(false);
  });

  test('forged, unsigned and replayed webhooks are refused', async () => {
    const { buyer, video, data } = await openPurchase({ price: 2500 });
    const paymentId = whopPay(whopCheckoutFor(data.reference).id);

    const wrongSecret = paidWebhook(paymentId, data.reference, { secret: 'ws_not_the_secret' });
    expect((await deliver('whop', wrongSecret)).status).toBe(400);
    const unsigned = { raw: wrongSecret.raw, headers: { 'Content-Type': 'application/json' } };
    expect((await deliver('whop', unsigned)).status).toBe(400);
    const stale = paidWebhook(paymentId, data.reference, { timestamp: Math.floor(Date.now() / 1000) - 600 });
    expect((await deliver('whop', stale)).status).toBe(400);
    const tampered = paidWebhook(paymentId, data.reference);
    expect((await deliver('whop', { ...tampered, raw: tampered.raw.replace('payment.succeeded', 'payment.failed') })).status).toBe(400);

    expect(await hasAccess(buyer, video)).toBe(false);
  });

  test('the webhook body is never trusted: an unpaid payment stays unpaid', async () => {
    const { buyer, video, data } = await openPurchase({ price: 2000 });
    const paymentId = whopPay(whopCheckoutFor(data.reference).id, { status: 'failed' });
    // Claims success; Whop says it failed.
    expect((await deliver('whop', paidWebhook(paymentId, data.reference))).status).toBe(200);
    expect(await hasAccess(buyer, video)).toBe(false);
    expect(await attemptOf(data.reference)).toMatchObject({ status: 'failed', failure_code: 'card_declined' });
    const back = await verify(buyer, data.reference);
    expect(back.status).toBe(400);
  });

  test('events for payments Hallos didn’t open are acknowledged and ignored', async () => {
    const hook = whopWebhook({ type: 'payment.succeeded', data: { id: 'pay_someone_else', metadata: { reference: 'not_ours' } } });
    expect((await deliver('whop', hook)).status).toBe(200);
    const { rows } = await query("SELECT outcome FROM payment_webhook_events WHERE provider = 'whop' ORDER BY id DESC LIMIT 1");
    expect(rows[0].outcome).toBe('ignored_not_ours');
  });

  test('payment test accounts check out in the Whop sandbox; nobody is credited', async () => {
    const creator = await makeUser({ role: 'creator' });
    const tester = await makeUser({ firstname: 'Tester' });
    expect((await api('POST', '/api/admin/payments/test-accounts', { token: root.token, body: { userId: tester.id } })).status).toBe(200);
    try {
      const { data, video } = await openPurchase({ price: 6000, buyer: tester, creator });
      expect(data.environment).toBe('sandbox');
      const created = calls.find((c) => c.gateway === 'whop' && c.path === '/whop/checkout_configurations');
      expect(created.key).toBe(config.keys.whopTest);
      expect(created.body.account_id).toBe(config.keys.whopAccountTest);

      const paymentId = whopPay(whopCheckoutFor(data.reference).id);
      expect((await deliver('whop', paidWebhook(paymentId, data.reference, { mode: 'test' }))).status).toBe(200);
      expect(await hasAccess(tester, video)).toBe(true);
      expect(await balance(creator.id, 'NGN')).toBe(0);
      const { rows } = await query('SELECT gateway, kind FROM test_payments WHERE reference = $1', [data.reference]);
      expect(rows).toEqual([{ gateway: 'whop', kind: 'purchase' }]);
    } finally {
      await api('DELETE', `/api/admin/payments/test-accounts/${tester.id}`, { token: root.token });
    }
  });

  test('wallet top-ups: the wallet gets the amount asked for; only the owner can confirm', async () => {
    const person = await makeUser({ firstname: 'TopUp' });
    const res = await api('POST', '/api/wallet/topup/initialize', { token: person.token, body: { currency: 'NGN', amount: 2000 } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ gateway: 'whop', amount: 2000, reference: expect.stringMatching(/^topup_/) });
    expect(res.body.total).toBeGreaterThan(2000);
    const paymentId = whopPay(whopCheckoutFor(res.body.reference).id);

    const stranger = await makeUser();
    const blocked = await api('POST', '/api/wallet/topup/verify', { token: stranger.token, body: { reference: res.body.reference, gateway: 'whop', paymentId } });
    expect(blocked.status).toBe(403);

    const ok = await api('POST', '/api/wallet/topup/verify', { token: person.token, body: { reference: res.body.reference, gateway: 'whop', paymentId } });
    expect(ok.status).toBe(200);
    expect(await balance(person.id, 'NGN')).toBe(2000);
    expect((await deliver('whop', paidWebhook(paymentId, res.body.reference))).status).toBe(200);
    const again = await api('POST', '/api/wallet/topup/verify', { token: person.token, body: { reference: res.body.reference, gateway: 'whop' } });
    expect(again.body).toMatchObject({ success: true, alreadyProcessed: true });
    expect(await balance(person.id, 'NGN')).toBe(2000);
  });

  test('a missed webhook is settled by the reconciler', async () => {
    const { creator, buyer, video, data } = await openPurchase({ price: 4500 });
    whopPay(whopCheckoutFor(data.reference).id);
    await query("UPDATE payment_attempts SET created_at = NOW() - INTERVAL '15 minutes' WHERE reference = $1", [data.reference]);

    const run = await api('POST', '/api/admin/payments/whop/reconcile', { token: root.token });
    expect(run.status).toBe(200);
    expect(run.body.data.checkouts.settled).toBeGreaterThanOrEqual(1);
    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'NGN')).toBe(4500);
    expect((await attemptOf(data.reference)).settled_via).toBe('reconcile');
  });

  test('stuck payments list a paid, unsettled Whop payment and staff can settle it', async () => {
    const { buyer, video, data } = await openPurchase({ price: 3500 });
    whopPay(whopCheckoutFor(data.reference).id);
    const list = await api('GET', '/api/admin/payments/stuck?refresh=1', { token: root.token });
    expect(list.status).toBe(200);
    expect(list.body.data.items.find((i) => i.reference === data.reference)).toMatchObject({ gateway: 'whop', kind: 'purchase', amount: 3500 });

    const settle = await api('POST', '/api/admin/payments/stuck/settle', { token: root.token, body: { gateway: 'whop', reference: data.reference } });
    expect(settle.status).toBe(200);
    expect(settle.body.data).toMatchObject({ kind: 'purchase', settled: true });
    expect(await hasAccess(buyer, video)).toBe(true);
  });

  test('refunds go back through Whop, take back the earnings and end access', async () => {
    const refunder = await makeStaff(['payments.view', 'payments.refund'], { firstname: 'WhopRefunds' });
    const { creator, buyer, video, data } = await openPurchase({ price: 9000 });
    const paymentId = whopPay(whopCheckoutFor(data.reference).id);
    await deliver('whop', paidWebhook(paymentId, data.reference));
    const { rows } = await query('SELECT id::text AS id FROM purchases WHERE payment_reference = $1', [data.reference]);

    behaviour.whopRefund = 'refuse';
    const refused = await api('POST', `/api/admin/payments/purchase/${rows[0].id}/refund`, { token: refunder.token, body: { reason: 'Integration test refund' } });
    expect(refused.status).toBe(200);
    expect(refused.body.data.status).toBe('failed');
    expect(await balance(creator.id, 'NGN')).toBe(9000);
    expect(await hasAccess(buyer, video)).toBe(true);

    behaviour.whopRefund = 'accept';
    const res = await api('POST', `/api/admin/payments/purchase/${rows[0].id}/refund`, { token: refunder.token, body: { reason: 'Integration test refund' } });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'completed', gateway: 'whop' });
    const sent = calls.filter((c) => c.gateway === 'whop' && c.method === 'POST' && c.path === `/whop/payments/${paymentId}/refund`);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(sent[sent.length - 1].key).toBe(config.keys.whopLive);
    expect(sent[sent.length - 1].body.partial_amount).toBeUndefined(); // the whole payment, fee included
    expect(await balance(creator.id, 'NGN')).toBe(0);
    expect(await hasAccess(buyer, video)).toBe(false);
  });

  test('disputes are recorded and the checkout marked', async () => {
    const { data } = await openPurchase({ price: 1500 });
    const paymentId = whopPay(whopCheckoutFor(data.reference).id);
    await deliver('whop', paidWebhook(paymentId, data.reference));
    const hook = whopWebhook({
      type: 'dispute.created',
      data: { id: `dspt_${Date.now()}`, status: 'needs_response', reason: 'fraudulent', amount: 15.5, currency: 'ngn', payment: { id: paymentId }, evidence_due_at: new Date(Date.now() + 7 * 86400000).toISOString() },
    });
    expect((await deliver('whop', hook)).status).toBe(200);
    const list = await api('GET', '/api/admin/payments/disputes', { token: root.token });
    expect(list.body.data.find((d) => d.reference === data.reference)).toMatchObject({ status: 'needs_response', reason: 'fraudulent', gateway: 'whop' });
    expect((await attemptOf(data.reference)).status).toBe('disputed');
  });

  test('analytics count Whop checkouts, payments, fees and webhooks', async () => {
    const res = await api('GET', '/api/admin/payments/analytics?days=1', { token: root.token });
    expect(res.status).toBe(200);
    const whopNgn = res.body.data.gateways.find((g) => g.gateway === 'whop' && g.currency === 'NGN');
    expect(whopNgn.checkouts).toBeGreaterThan(5);
    expect(whopNgn.paid).toBeGreaterThan(3);
    expect(whopNgn.buyerFees).toBeGreaterThan(0);
    expect(whopNgn.mismatched).toBeGreaterThanOrEqual(1);
    expect(res.body.data.whopWebhooks.received).toBeGreaterThan(0);
    expect(res.body.data.whopSettledVia.map((v) => v.via)).toEqual(expect.arrayContaining(['webhook', 'verify', 'reconcile']));
    const attemptsList = await api('GET', '/api/admin/payments/attempts?gateway=whop&status=amount_mismatch', { token: root.token });
    expect(attemptsList.body.data.items.length).toBeGreaterThanOrEqual(1);
  });
});

describe('dollars on Whop', () => {
  beforeAll(() => useWhop(['checkout_usd']));
  afterAll(resetSelection);

  test('USD checkouts use the dollar fee and credit the creator in dollars', async () => {
    const { creator, buyer, video, data } = await openPurchase({ price: 20, currency: 'USD' });
    expect(data.gateway).toBe('whop');
    expect(data.pricing.total).toBe(Math.ceil(((2000 + 30) * 10000) / (10000 - 420)) / 100);
    const checkout = whopCheckoutFor(data.reference);
    expect(checkout.body.variant.currency).toBe('usd');
    const paymentId = whopPay(checkout.id);
    expect((await deliver('whop', paidWebhook(paymentId, data.reference))).status).toBe(200);
    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'USD')).toBe(20);
  });
});

describe('failover', () => {
  afterAll(resetSelection);

  test('when Whop is down: failover off says so; failover on moves the checkout to Paystack', async () => {
    await useWhop(['checkout_ngn']);
    behaviour.whopCheckout = 'down';
    const off = await openPurchase({ price: 1200 });
    expect(off.res.status).toBe(500);

    expect((await select('failover', 'on')).status).toBe(200);
    const on = await openPurchase({ price: 1200 });
    expect(on.res.status).toBe(200);
    expect(on.res.body.gateway).toBe('paystack');
    expect(on.data.failoverFrom).toBe('whop');
    expect(on.data.authorizationUrl).toMatch(/^https:\/\/checkout\.fake\//);

    // Repeated failures opened the circuit breaker: staff can see it.
    const status = await api('GET', '/api/admin/payments/whop/status', { token: root.token });
    expect(status.body.data.health.live.circuit).toBe('open');
    await new Promise((resolve) => setTimeout(resolve, 1700)); // the test cooldown
  });

  test('a refusal from Whop never fails over', async () => {
    await useWhop(['checkout_ngn']);
    await select('failover', 'on');
    behaviour.whopCheckout = 'refuse';
    const res = await openPurchase({ price: 1300 });
    expect(res.res.status).toBe(500);
    expect(calls.filter((c) => c.gateway === 'paystack' && c.path === '/transaction/initialize')).toHaveLength(0);
  });

  test('switching back to Paystack is instant; earlier Whop payments still settle on Whop', async () => {
    await useWhop(['checkout_ngn']);
    const { creator, buyer, video, data } = await openPurchase({ price: 2200 });
    await select('checkout_ngn', 'paystack');
    const paymentId = whopPay(whopCheckoutFor(data.reference).id);
    expect((await deliver('whop', paidWebhook(paymentId, data.reference))).status).toBe(200);
    expect(await hasAccess(buyer, video)).toBe(true);
    expect(await balance(creator.id, 'NGN')).toBe(2200);
    const fresh = await openPurchase({ price: 2200 });
    expect(fresh.res.body.gateway).toBe('paystack');
  });
});

describe('naira withdrawals through Whop', () => {
  afterAll(resetSelection);

  test('switching asks Whop which payouts it supports; a payout completed on Whop finishes the withdrawal', async () => {
    const res = await select('withdrawal_ngn', 'whop', 'Paying creators from Whop');
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.gateway === 'whop' && c.path === '/whop/payouts/supported_methods' && c.query.country === 'NG')).toBe(true);

    // A withdrawal already sent to Whop (as walletController does after locking the money).
    const creator = await makeUser({ role: 'creator', firstname: 'Payee' });
    await query(
      `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'NGN', 0, 500000, NOW(), NOW())`,
      [creator.id]
    );
    const whopPayout = `wdrl_it_${Date.now()}`;
    await query(
      `INSERT INTO payouts (id, user_id, amount, platform_fee, gateway_fee, net_amount, currency, payment_gateway, bank_name, account_number, account_name, transfer_reference, status, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 5000, 500, 0, 4500, 'NGN', 'whop', 'Access Bank', '0123456789', 'Payee Integration', $2, 'processing', NOW(), NOW())`,
      [creator.id, whopPayout]
    );
    setWhopPayout(whopPayout, { id: whopPayout, status: 'completed', currency: 'ngn' });
    expect((await deliver('whop', whopWebhook({ type: 'payout.updated', data: { id: whopPayout, status: 'completed' } }))).status).toBe(200);
    const { rows } = await query('SELECT status FROM payouts WHERE transfer_reference = $1', [whopPayout]);
    expect(rows[0].status).toBe('completed');
    const wallet = await query("SELECT balance_pending FROM wallet_accounts WHERE user_id = $1 AND currency = 'NGN'", [creator.id]);
    expect(Number(wallet.rows[0].balance_pending)).toBe(0);
    expect(whopPayoutsList().length).toBeGreaterThanOrEqual(1);
  });

  test('a failed Whop payout returns the money to the creator’s wallet', async () => {
    const creator = await makeUser({ role: 'creator', firstname: 'Payee2' });
    await query(
      `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'NGN', 0, 300000, NOW(), NOW())`,
      [creator.id]
    );
    const whopPayout = `wdrl_fail_${Date.now()}`;
    await query(
      `INSERT INTO payouts (id, user_id, amount, platform_fee, gateway_fee, net_amount, currency, payment_gateway, bank_name, account_number, account_name, transfer_reference, status, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 3000, 300, 0, 2700, 'NGN', 'whop', 'Access Bank', '0123456789', 'Payee Two', $2, 'processing', NOW(), NOW())`,
      [creator.id, whopPayout]
    );
    setWhopPayout(whopPayout, { id: whopPayout, status: 'failed', currency: 'ngn', failure: { code: 'bank_declined', message: 'Bank declined' } });
    expect((await deliver('whop', whopWebhook({ type: 'payout.updated', data: { id: whopPayout } }))).status).toBe(200);
    const { rows } = await query('SELECT status, failure_reason FROM payouts WHERE transfer_reference = $1', [whopPayout]);
    expect(rows[0]).toEqual({ status: 'failed', failure_reason: 'Bank declined' });
    expect(await balance(creator.id, 'NGN')).toBe(3000);
  });

  test('the payout balance check compares what creators are owed', async () => {
    await select('withdrawal_ngn', 'paystack');
    const res = await api('GET', '/api/admin/payments/payout-balance?refresh=1', { token: root.token });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ source: 'paystack', currency: 'NGN', owed: expect.any(Number) });
  });
});
