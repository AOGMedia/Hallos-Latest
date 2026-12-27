/**
 * A local stand-in for Paystack and Stripe, so the tests can check out, refund
 * and sign webhooks without any real gateway. The test server is pointed here
 * (see helpers/server.js); only the calls Hallos makes are answered.
 *
 * Every call is recorded (method, path, body, which key was used), so a test
 * can check that a refund went to the right gateway with the right key, or
 * that nothing was sent at all.
 */
const http = require('http');
const crypto = require('crypto');
const Stripe = require('stripe');
const { config } = require('./config');

const calls = [];
const behaviour = {
  paystackRefund: 'accept', // accept | refuse | down
  stripeRefund: 'accept',
  paystackCheckout: 'accept', // accept | down (for failover)
  whopCheckout: 'accept', // accept | refuse | down
  whopRefund: 'accept', // accept | refuse | down
  whopPayout: 'accept', // accept | fail
  whopWebhook: { consecutive_failures: 0, disabled_at: null },
  // GetStream as it can be on a busy night (the load test turns these up):
  streamDelayMs: 0, // added to every GetStream answer
  streamRefuseRate: 0, // share of quiz events turned away with 429, 0 to 1
  streamRecordings: [], // what GET .../recordings lists ({ filename, url, session_id, start_time, end_time })
};
const reversed = new Set(); // Paystack payments already refunded
// Checkouts opened through the fake, so verify can answer like the real gateway.
// `paid` lists the ones the buyer has "paid" (see markPaid).
const opened = new Map();
const paid = new Set();
let nextId = 1000;

/** Pretends the buyer finished paying this checkout (Paystack reference or Stripe session id). */
const markPaid = (reference) => paid.add(reference);
/** What a checkout was opened with: { amount, currency, metadata, ... } or undefined. */
const openedCheckout = (reference) => opened.get(reference);

const readBody = (req) =>
  new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
  });

const parse = (raw, type) => {
  if (!raw) return {};
  if (String(type).includes('application/json')) {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw)); // Stripe sends forms
};

const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

function paystack(req, res, path, body, url) {
  let m;
  if (req.method === 'POST' && path === '/transaction/initialize' && behaviour.paystackCheckout === 'down') {
    return send(res, 503, { status: false, message: 'Service unavailable' });
  }
  if (req.method === 'POST' && path === '/transaction/initialize') {
    opened.set(body.reference, { gateway: 'paystack', amount: Number(body.amount), currency: body.currency, metadata: body.metadata, callback: body.callback_url });
    return send(res, 200, {
      status: true,
      data: { authorization_url: `https://checkout.fake/${body.reference}`, access_code: `ac_${body.reference}`, reference: body.reference },
    });
  }
  if (req.method === 'GET' && (m = path.match(/^\/transaction\/verify\/(.+)$/))) {
    const ref = decodeURIComponent(m[1]);
    const checkout = opened.get(ref);
    if (checkout) {
      // A checkout opened through the fake: unpaid until markPaid().
      const status = reversed.has(ref) ? 'reversed' : paid.has(ref) ? 'success' : 'abandoned';
      return send(res, 200, {
        status: true,
        data: { id: 5000 + (ref.length % 100), reference: ref, status, amount: checkout.amount, currency: checkout.currency, metadata: checkout.metadata, domain: 'live' },
      });
    }
    return send(res, 200, { status: true, data: { id: 5000 + (ref.length % 100), reference: ref, status: reversed.has(ref) ? 'reversed' : 'success' } });
  }
  if (req.method === 'GET' && path === '/refund') {
    return send(res, 200, { status: true, data: [] });
  }
  if (req.method === 'POST' && path === '/refund') {
    if (behaviour.paystackRefund === 'refuse') return send(res, 400, { status: false, message: 'Refund cannot be processed for this transaction.' });
    if (behaviour.paystackRefund === 'down') return send(res, 503, { status: false, message: 'Service unavailable' });
    reversed.add(body.transaction);
    return send(res, 200, { status: true, data: { id: (nextId += 1), status: 'pending' } });
  }
  if (req.method === 'GET' && (m = path.match(/^\/refund\/(.+)$/))) {
    return send(res, 200, { status: true, data: { id: m[1], status: 'processed' } });
  }
  return send(res, 404, { status: false, message: `Fake Paystack has no ${req.method} ${url}` });
}

/** Stripe sends nested form fields as "metadata[type]"; this gathers one group back into an object. */
const group = (body, name) =>
  Object.fromEntries(
    Object.entries(body)
      .filter(([k]) => k.startsWith(`${name}[`))
      .map(([k, v]) => [k.slice(name.length + 1, -1), v])
  );

function stripe(req, res, path, body) {
  let m;
  if (req.method === 'POST' && path === '/v1/checkout/sessions') {
    // Random like Stripe's: the test database keeps sessions from earlier runs.
    const id = `cs_fake_${crypto.randomBytes(8).toString('hex')}`;
    opened.set(id, {
      gateway: 'stripe',
      amount: Number(body['line_items[0][price_data][unit_amount]']),
      currency: String(body['line_items[0][price_data][currency]'] || 'usd'),
      metadata: group(body, 'metadata'),
      success: body.success_url,
    });
    return send(res, 200, { id, object: 'checkout.session', url: `https://checkout.fake/${id}` });
  }
  if (req.method === 'GET' && (m = path.match(/^\/v1\/checkout\/sessions\/([^/]+)$/))) {
    const checkout = opened.get(m[1]);
    if (checkout) {
      return send(res, 200, {
        id: m[1],
        object: 'checkout.session',
        livemode: true,
        payment_intent: `pi_for_${m[1]}`,
        payment_status: paid.has(m[1]) ? 'paid' : 'unpaid',
        amount_total: checkout.amount,
        currency: checkout.currency,
        metadata: checkout.metadata,
      });
    }
    return send(res, 200, { id: m[1], object: 'checkout.session', payment_intent: `pi_for_${m[1]}` });
  }
  if (req.method === 'POST' && path === '/v1/refunds') {
    if (behaviour.stripeRefund === 'refuse') return send(res, 400, { error: { type: 'invalid_request_error', message: 'Charge has already been refunded.' } });
    if (behaviour.stripeRefund === 'down') return send(res, 503, { error: { type: 'api_error', message: 'Service unavailable' } });
    return send(res, 200, { id: `re_fake_${(nextId += 1)}`, object: 'refund', status: 'succeeded' });
  }
  if (req.method === 'GET' && (m = path.match(/^\/v1\/refunds\/([^/]+)$/))) {
    return send(res, 200, { id: m[1], object: 'refund', status: 'succeeded' });
  }
  return send(res, 404, { error: { type: 'invalid_request_error', message: `Fake Stripe has no ${req.method} ${path}` } });
}

// ---------- Whop (under /whop) ----------

const whopCheckouts = new Map(); // ch_ id → { body, key, idempotencyKey, purchaseUrl }
const whopPayments = new Map(); // pay_ id → payment object
const whopPayouts = new Map(); // wdrl_ id → payout object
const whopIdempotency = new Map(); // key → response

const whopMoney = (minor, currency) => ({ amount: (minor / 100).toFixed(2), currency: String(currency).toLowerCase(), decimals: 2, display_decimals: 2 });

function whop(req, res, path, body, query) {
  let m;
  const idem = req.headers['idempotency-key'];
  const replay = (key, make) => {
    if (key && whopIdempotency.has(key)) return whopIdempotency.get(key);
    const value = make();
    if (key) whopIdempotency.set(key, value);
    return value;
  };
  if (req.method === 'POST' && path === '/checkout_configurations') {
    if (behaviour.whopCheckout === 'down') return send(res, 503, { error: { type: 'server_error', message: 'Whop is down' } });
    if (behaviour.whopCheckout === 'refuse') return send(res, 422, { error: { type: 'invalid_request_error', message: 'Bad plan' } });
    const out = replay(idem, () => {
      const id = `ch_fake${crypto.randomBytes(6).toString('hex')}`;
      const purchaseUrl = `https://whop.fake/checkout/${id}/`;
      whopCheckouts.set(id, { body, idempotencyKey: idem, purchaseUrl });
      return { id, purchase_url: purchaseUrl, account_id: body.account_id, mode: 'payment', metadata: body.metadata, variant: { id: `plan_${id}` } };
    });
    return send(res, 200, out);
  }
  if (req.method === 'GET' && (m = path.match(/^\/payments\/([^/]+)$/))) {
    const payment = whopPayments.get(m[1]);
    return payment ? send(res, 200, payment) : send(res, 404, { error: { type: 'not_found', message: 'No payment' } });
  }
  if (req.method === 'GET' && path === '/payments') {
    return send(res, 200, { data: [...whopPayments.values()].reverse(), page_info: { has_next_page: false, end_cursor: null } });
  }
  if (req.method === 'POST' && (m = path.match(/^\/payments\/([^/]+)\/refund$/))) {
    if (behaviour.whopRefund === 'down') return send(res, 503, { error: { type: 'server_error', message: 'Whop is down' } });
    if (behaviour.whopRefund === 'refuse') return send(res, 422, { error: { type: 'invalid_request_error', message: 'Payment is not refundable' } });
    const payment = whopPayments.get(m[1]);
    if (!payment) return send(res, 404, { error: { type: 'not_found', message: 'No payment' } });
    const out = replay(idem, () => {
      const total = Math.round(Number(payment.total.amount) * 100);
      const part = body.partial_amount != null ? Math.round(Number(body.partial_amount) * 100) : total;
      const refunded = Math.min(total, Math.round(Number(payment.refunded_amount.amount) * 100) + part);
      payment.refunded_amount = whopMoney(refunded, payment.currency);
      payment.substatus = refunded >= total ? 'refunded' : 'partially_refunded';
      payment.refundable = refunded < total;
      return payment;
    });
    return send(res, 200, out);
  }
  if (req.method === 'GET' && (m = path.match(/^\/refunds\/([^/]+)$/))) {
    return send(res, 200, { id: m[1], status: 'succeeded' });
  }
  if (req.method === 'GET' && (m = path.match(/^\/webhooks\/([^/]+)$/))) {
    return send(res, 200, { id: m[1], url: 'https://api.fake/api/webhooks/whop', enabled: !behaviour.whopWebhook.disabled_at, events: [], ...behaviour.whopWebhook });
  }
  if (req.method === 'GET' && path === '/payouts/supported_methods') {
    if (query.supported_payout_method_id) {
      return send(res, 200, {
        data: [{
          id: query.supported_payout_method_id,
          delivery_type: 'bank_deposit',
          required_fields: [
            { id: 'fld_bank_account_number', label: 'Account number', type: 'bank_account_number', input_type: 'text', required: true },
            { id: 'fld_bank_account_name', label: 'Account name', type: 'bank_account_name', input_type: 'text', required: true },
          ],
        }],
        page_info: { has_next_page: false },
      });
    }
    return send(res, 200, { data: [{ id: 'podst_ng_bank', name: 'Nigerian bank transfer', delivery_type: 'bank_deposit', category: 'bank_deposit', parent_id: null }], page_info: { has_next_page: false } });
  }
  if (req.method === 'POST' && path === '/payouts/methods') {
    return send(res, 201, replay(idem, () => ({ object: 'payout_method', id: `potk_${crypto.randomBytes(4).toString('hex')}`, status: 'created', fields: body.fields, recipient: body.recipient })));
  }
  if (req.method === 'POST' && path === '/payouts/quotes') {
    if (!idem) return send(res, 400, { error: { type: 'invalid_request_error', message: 'Idempotency-Key is required' } });
    return send(res, 201, replay(idem, () => {
      const net = Math.round(Number(body.recipient_amount) * 100);
      return { id: `pout_${crypto.randomBytes(4).toString('hex')}`, quote_token: `qt_${crypto.randomBytes(6).toString('hex')}`, amount: whopMoney(net + 5000, body.currency), fee: whopMoney(5000, body.currency), net_amount: whopMoney(net, body.currency) };
    }));
  }
  if (req.method === 'POST' && path === '/payouts') {
    return send(res, 201, replay(idem, () => {
      const id = `wdrl_${crypto.randomBytes(6).toString('hex')}`;
      const payout = { object: 'payout', id, status: behaviour.whopPayout === 'fail' ? 'failed' : 'processing', currency: body.currency, metadata: body.metadata, failure: behaviour.whopPayout === 'fail' ? { code: 'bank_declined', message: 'Bank declined' } : null };
      whopPayouts.set(id, payout);
      return payout;
    }));
  }
  if (req.method === 'GET' && (m = path.match(/^\/payouts\/([^/]+)$/))) {
    const payout = whopPayouts.get(m[1]);
    return payout ? send(res, 200, payout) : send(res, 404, { error: { type: 'not_found', message: 'No payout' } });
  }
  return send(res, 404, { error: { type: 'not_found', message: `Fake Whop has no ${req.method} ${path}` } });
}

/**
 * Pretends the buyer paid a Whop checkout. Returns the payment id.
 * options: { amountMinor (defaults to the checkout price), currency, status: 'paid' | 'failed', withMetadata }
 */
function whopPay(checkoutId, { amountMinor, currency, status = 'paid', withMetadata = true } = {}) {
  const checkout = whopCheckouts.get(checkoutId);
  if (!checkout) throw new Error(`No fake Whop checkout ${checkoutId}`);
  const variant = checkout.body.variant || checkout.body.plan;
  const cur = currency || variant.currency;
  const minor = amountMinor ?? Math.round(Number(variant.initial_price) * 100);
  const id = `pay_fake${crypto.randomBytes(6).toString('hex')}`;
  whopPayments.set(id, {
    id,
    status: status === 'paid' ? 'paid' : 'open',
    substatus: status === 'paid' ? 'succeeded' : 'failed',
    currency: String(cur).toLowerCase(),
    total: whopMoney(minor, cur),
    amount_after_fees: whopMoney(Math.round(minor * 0.96), cur),
    refunded_amount: whopMoney(0, cur),
    refundable: status === 'paid',
    metadata: withMetadata ? checkout.body.metadata : {},
    checkout_configuration_id: checkoutId,
    failure_message: status === 'paid' ? null : 'Your card was declined.',
    decline_code: status === 'paid' ? null : 'card_declined',
    created_at: new Date().toISOString(),
    paid_at: status === 'paid' ? new Date().toISOString() : null,
  });
  return id;
}

/** The fake Whop checkout opened for a reference (via its metadata). */
const whopCheckoutFor = (reference) => {
  for (const [id, c] of whopCheckouts) if (c.body.metadata?.reference === reference) return { id, ...c };
  return null;
};
const whopPayment = (id) => whopPayments.get(id);
const setWhopPayout = (id, patch) => whopPayouts.set(id, { ...(whopPayouts.get(id) || {}), ...patch });
const whopPayoutsList = () => [...whopPayouts.values()];

/**
 * GetStream video, as the quiz room uses it (the quiz module is pointed here by
 * LIVE_QUIZ_STREAM_BASE_FOR_TESTS). Every call is accepted; custom events sent
 * into a call can be read back with streamEvents().
 */
async function getstream(req, res, path, body) {
  if (behaviour.streamDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, behaviour.streamDelayMs));
  if (behaviour.streamRefuseRate > 0 && /\/event$/.test(path) && Math.random() < behaviour.streamRefuseRate) {
    return send(res, 429, { code: 9, message: 'Too many requests, check response headers for more information.', StatusCode: 429 });
  }
  let m;
  if (req.method === 'POST' && (m = path.match(/^\/api\/v2\/video\/call\/([^/]+)\/([^/]+)$/))) {
    return send(res, 201, { call: { type: m[1], id: m[2], cid: `${m[1]}:${m[2]}` }, members: [], created: true, duration: '1ms' });
  }
  if (req.method === 'GET' && /\/recordings$/.test(path)) {
    return send(res, 200, { recordings: behaviour.streamRecordings, duration: '1ms' });
  }
  if (req.method === 'POST' && path === '/api/v2/users') {
    return send(res, 201, { users: Object.fromEntries((Object.values(body.users || {})).map((u) => [u.id, u])), duration: '1ms' });
  }
  return send(res, 201, { duration: '1ms' });
}

/** Quiz events the server sent into calls, oldest first ({ callId, ...event }). */
const streamEvents = () =>
  calls
    .filter((c) => c.gateway === 'getstream' && /\/event$/.test(c.path))
    .map((c) => ({ callId: c.path.split('/')[6], ...(c.body.custom || {}) }));

let server = null;

async function startFakeGateways() {
  server = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    const url = new URL(req.url, config.fakeGatewayUrl);
    const body = parse(raw, req.headers['content-type']);
    const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const gateway = url.pathname.startsWith('/api/v2/') ? 'getstream' : url.pathname.startsWith('/whop/') ? 'whop' : url.pathname.startsWith('/v1/') ? 'stripe' : 'paystack';
    calls.push({ gateway, method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, key });
    if (url.pathname.startsWith('/files/')) {
      // A recording file, as GetStream's download link serves it.
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      return res.end(Buffer.from(`fake video ${url.pathname}`));
    }
    if (gateway === 'getstream') return getstream(req, res, url.pathname, body);
    if (gateway === 'whop') return whop(req, res, url.pathname.slice('/whop'.length), body, Object.fromEntries(url.searchParams));
    return gateway === 'stripe' ? stripe(req, res, url.pathname, body) : paystack(req, res, url.pathname, body, req.url);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.fakeGatewayPort, '127.0.0.1', resolve);
  });
}

async function stopFakeGateways() {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
  server = null;
}

function resetFakeGateways() {
  calls.length = 0;
  behaviour.paystackRefund = 'accept';
  behaviour.stripeRefund = 'accept';
  behaviour.paystackCheckout = 'accept';
  behaviour.whopCheckout = 'accept';
  behaviour.whopRefund = 'accept';
  behaviour.whopPayout = 'accept';
  behaviour.whopWebhook = { consecutive_failures: 0, disabled_at: null };
  behaviour.streamDelayMs = 0;
  behaviour.streamRefuseRate = 0;
  behaviour.streamRecordings = [];
}

// ---------- Webhooks, signed the way each gateway signs them ----------

const reference = (prefix = 'ref') => `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

/** A Paystack charge.success webhook. mode "test" signs with the test key and marks it a test payment. */
function paystackWebhook({ reference: ref, amountNaira, metadata, mode = 'live', email = 'buyer@integration.test' }) {
  const body = {
    event: 'charge.success',
    data: {
      id: Math.floor(Math.random() * 1e9),
      domain: mode,
      status: 'success',
      reference: ref,
      amount: Math.round(amountNaira * 100),
      currency: 'NGN',
      metadata,
      customer: { email, first_name: 'Test', last_name: 'Buyer' },
    },
  };
  const raw = JSON.stringify(body);
  const secret = mode === 'test' ? config.keys.paystackTest : config.keys.paystackWebhook;
  const signature = crypto.createHmac('sha512', secret).update(raw).digest('hex');
  return { raw, headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signature } };
}

/** A Stripe checkout.session.completed webhook. */
function stripeWebhook({ sessionId, amountDollars, metadata, mode = 'live' }) {
  const event = {
    id: `evt_${crypto.randomBytes(8).toString('hex')}`,
    object: 'event',
    type: 'checkout.session.completed',
    livemode: mode === 'live',
    data: {
      object: {
        id: sessionId,
        object: 'checkout.session',
        livemode: mode === 'live',
        amount_total: Math.round(amountDollars * 100),
        currency: 'usd',
        payment_status: 'paid',
        metadata,
      },
    },
  };
  const raw = JSON.stringify(event);
  const secret = mode === 'test' ? config.keys.stripeWebhookTest : config.keys.stripeWebhookLive;
  const signature = new Stripe('sk_unused').webhooks.generateTestHeaderString({ payload: raw, secret });
  return { raw, headers: { 'Content-Type': 'application/json', 'stripe-signature': signature } };
}

/** A Whop webhook, signed the Standard Webhooks way with the live or sandbox secret. */
function whopWebhook({ type, data, mode = 'live', id, timestamp, secret }) {
  const { headersFor } = require('../../../modules/whop/signature');
  const raw = JSON.stringify({ id: id || `msg_${crypto.randomBytes(8).toString('hex')}`, type, api_version: 'v1', timestamp: new Date().toISOString(), data });
  const key = secret || (mode === 'test' ? config.keys.whopWebhookTest : config.keys.whopWebhookLive);
  return { raw, headers: { 'Content-Type': 'application/json', ...headersFor(key, raw, { id: id || undefined, timestamp }) } };
}

/** Sends a signed webhook to the test server. */
async function deliver(gatewayName, { raw, headers }) {
  const res = await fetch(`${config.baseUrl}/api/webhooks/${gatewayName}`, { method: 'POST', headers, body: raw });
  return { status: res.status, text: await res.text() };
}

module.exports = {
  startFakeGateways,
  stopFakeGateways,
  resetFakeGateways,
  calls,
  behaviour,
  markPaid,
  openedCheckout,
  streamEvents,
  reference,
  paystackWebhook,
  stripeWebhook,
  whopWebhook,
  whopPay,
  whopCheckoutFor,
  whopPayment,
  setWhopPayout,
  whopPayoutsList,
  deliver,
};
