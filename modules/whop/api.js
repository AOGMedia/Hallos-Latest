/**
 * The Whop API calls Hallos makes, each returning a plain, normalised object so
 * the rest of the code never depends on Whop's field names (which differ
 * between API versions). See https://docs.whop.com/api-reference.
 */
const client = require('./client');
const config = require('./config');
const { minorToMajor, readMoney, decimalsOf } = require('./money');

const lower = (value) => String(value || '').toLowerCase();

// --- Checkout -------------------------------------------------------------------------

function checkoutBody({ mode, title, currency, chargeMinor, metadata, redirectUrl, kind }) {
  const price = minorToMajor(chargeMinor, decimalsOf(currency));
  const name = String(title || 'Hallos purchase').slice(0, 80);
  const meta = Object.fromEntries(
    Object.entries(metadata || {})
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .slice(0, 40)
      .map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 500)])
  );
  if (config.checkoutShape() === 'legacy') {
    return {
      plan: {
        company_id: config.accountId(mode),
        currency: lower(currency),
        initial_price: price,
        plan_type: 'one_time',
        title: name,
        visibility: 'hidden',
        product: { external_identifier: `hallos-${kind}`, title: `Hallos ${kind.replace(/_/g, ' ')}` },
      },
      redirect_url: redirectUrl,
      metadata: meta,
    };
  }
  return {
    account_id: config.accountId(mode),
    mode: 'payment',
    redirect_url: redirectUrl,
    metadata: meta,
    variant: {
      title: name,
      billing_type: 'one_time',
      initial_price: price,
      currency: lower(currency),
      visibility: 'hidden',
    },
  };
}

/** Opens a one-time checkout. Returns { id, purchaseUrl, planId }. */
async function createCheckout({ mode, idempotencyKey, ...input }) {
  const res = await client.post('/checkout_configurations', checkoutBody({ mode, ...input }), { mode, idempotencyKey });
  const id = res?.id;
  const purchaseUrl = res?.purchase_url || (id ? `https://whop.com/checkout/${id}/` : null);
  if (!id || !purchaseUrl) throw new client.WhopApiError('Whop didn’t return a checkout.', { definite: false });
  return { id, purchaseUrl, planId: res?.variant?.id || res?.plan?.id || null };
}

// --- Payments -------------------------------------------------------------------------

const REFUNDED = new Set(['refunded', 'auto_refunded']);
const DISPUTED = /dispute|resolution/;

/** A Whop payment in Hallos terms. */
function normalisePayment(p, mode) {
  if (!p || typeof p !== 'object') return null;
  const currency = String(p.currency || p.total?.currency || '').toUpperCase();
  const status = lower(p.status);
  const substatus = lower(p.substatus);
  const totalMinor = readMoney(p.total ?? p.subtotal ?? p.amount_charged ?? p.final_amount, currency);
  const afterFeesMinor = readMoney(p.amount_after_fees, currency);
  const refundedMinor = readMoney(p.refunded_amount, currency) || 0;
  return {
    id: p.id,
    mode,
    livemode: mode !== 'test',
    status,
    substatus,
    paid: status === 'paid' && !REFUNDED.has(substatus),
    failed: substatus === 'failed' || ['void', 'uncollectible'].includes(status),
    disputed: DISPUTED.test(substatus),
    currency,
    totalMinor,
    feeMinor: totalMinor != null && afterFeesMinor != null ? Math.max(0, totalMinor - afterFeesMinor) : null,
    refundedMinor,
    refundable: p.refundable !== false,
    metadata: p.metadata && typeof p.metadata === 'object' ? p.metadata : {},
    checkoutConfigurationId: p.checkout_configuration_id || p.checkout_configuration?.id || null,
    failureMessage: p.failure_message || null,
    declineCode: p.decline_code || null,
    paymentMethodType: p.payment_method_type || null,
    customerEmail: p.customer_email || p.user?.email || null,
    paidAt: p.paid_at || p.created_at || null,
  };
}

async function retrievePayment(id, mode) {
  const res = await client.get(`/payments/${encodeURIComponent(id)}`, { mode });
  return normalisePayment(res, mode);
}

/**
 * Paid payments created since `since`, at most `max` read. Filtered here
 * rather than by query parameter, so the result doesn't depend on how Whop
 * parses list filters.
 */
async function listPaidPayments({ mode, since, max = 1000 }) {
  const out = [];
  let after;
  let read = 0;
  while (read < max) {
    const res = await client.get('/payments', {
      mode,
      query: {
        account_id: config.accountId(mode),
        created_after: since.toISOString(),
        first: 100,
        ...(after ? { after } : {}),
      },
    });
    const rows = Array.isArray(res?.data) ? res.data : [];
    read += rows.length;
    out.push(...rows.map((p) => normalisePayment(p, mode)).filter((p) => p?.paid));
    if (!res?.page_info?.has_next_page || !rows.length) break;
    after = res.page_info.end_cursor;
  }
  return out;
}

/** A cheap authenticated call: proves the key works for this account. */
async function testConnection(mode) {
  await client.get('/payments', { mode, query: { account_id: config.accountId(mode), first: 1 }, retries: 0, ignoreBreaker: true, timeoutMs: 10000 });
  return true;
}

// --- Refunds --------------------------------------------------------------------------

/** Refunds a payment (all of it unless partialMinor). Returns { id, status, refundedMinor }. */
async function refundPayment({ paymentId, mode, idempotencyKey, partialMinor = null, currency, note }) {
  const body = {};
  if (partialMinor != null) body.partial_amount = minorToMajor(partialMinor, decimalsOf(currency));
  if (note) body.metadata = { note: String(note).slice(0, 500) };
  const res = await client.post(`/payments/${encodeURIComponent(paymentId)}/refund`, body, { mode, idempotencyKey });
  const payment = normalisePayment(res, mode);
  // The refund endpoint answers with the updated payment; refunds are immediate on Whop.
  return { id: res?.refund?.id || res?.latest_refund?.id || null, status: 'succeeded', refundedMinor: payment?.refundedMinor ?? null, payment };
}

async function retrieveRefund(id, mode) {
  const res = await client.get(`/refunds/${encodeURIComponent(id)}`, { mode });
  return { id: res?.id, status: lower(res?.status) || 'pending', failureReason: res?.failure_reason || null };
}

// --- Webhook endpoint health ----------------------------------------------------------

async function retrieveWebhook(id, mode) {
  const res = await client.get(`/webhooks/${encodeURIComponent(id)}`, { mode, retries: 0 });
  return {
    id: res?.id,
    url: res?.url,
    enabled: res?.enabled !== false,
    events: res?.events || [],
    consecutiveFailures: Number(res?.consecutive_failures || 0),
    failingSince: res?.failing_since || null,
    lastFailureAt: res?.last_failure_at || null,
    disabledAt: res?.disabled_at || null,
    disabledReason: res?.disabled_reason || null,
    testPassedAt: res?.test_passed_at || null,
  };
}

// --- Payouts (creator withdrawals through Whop) ----------------------------------------

/** Whop's bank payout methods for Nigeria in naira, to third parties. */
async function nigerianBankPayoutMethods(mode, { includeBanks = true } = {}) {
  const res = await client.get('/payouts/supported_methods', {
    mode,
    query: {
      account_id: config.accountId(mode),
      country: 'NG',
      destination_currency: 'ngn',
      party_type: 'third_party',
      include_individual_banks: Boolean(includeBanks),
      first: 100,
    },
  });
  const rows = Array.isArray(res?.data) ? res.data : [];
  return rows
    .filter((m) => m.delivery_type === 'bank_deposit' || m.category === 'bank_deposit')
    .map((m) => ({ id: m.id, name: m.name || null, parentId: m.parent_id || null }));
}

/** The fields Whop needs for one payout method (third party, naira). */
async function payoutRequiredFields(mode, supportedMethodId) {
  const res = await client.get('/payouts/supported_methods', {
    mode,
    query: {
      account_id: config.accountId(mode),
      supported_payout_method_id: supportedMethodId,
      destination_currency: 'ngn',
      party_type: 'third_party',
    },
  });
  const method = (Array.isArray(res?.data) ? res.data : []).find((m) => m.id === supportedMethodId) || res?.data?.[0];
  return Array.isArray(method?.required_fields) ? method.required_fields : [];
}

async function createPayoutMethod({ mode, idempotencyKey, supportedMethodId, fields, recipient, nickname }) {
  const res = await client.post(
    '/payouts/methods',
    {
      account_id: config.accountId(mode),
      supported_payout_method_id: supportedMethodId,
      destination_currency: 'ngn',
      fields,
      recipient,
      nickname,
    },
    { mode, idempotencyKey }
  );
  if (!res?.id) throw new client.WhopApiError('Whop didn’t save the bank account.', { definite: false });
  return { id: res.id, status: res.status || 'created' };
}

async function createPayoutQuote({ mode, idempotencyKey, payoutMethodId, recipientMinor, currency }) {
  const res = await client.post(
    '/payouts/quotes',
    {
      account_id: config.accountId(mode),
      payout_method_id: payoutMethodId,
      recipient_amount: minorToMajor(recipientMinor, decimalsOf(currency)),
      currency: lower(currency),
      speed: 'standard',
    },
    { mode, idempotencyKey }
  );
  if (!res?.quote_token) throw new client.WhopApiError('Whop didn’t return a payout quote.', { definite: false });
  return {
    id: res.id,
    quoteToken: res.quote_token,
    amountMinor: readMoney(res.amount, currency),
    feeMinor: readMoney(res.fee, currency),
    netMinor: readMoney(res.net_amount, currency),
    amountMajor: res.amount && typeof res.amount === 'object' ? Number(res.amount.amount) : Number(res.amount),
    expiresAt: res.expires_at || null,
  };
}

function normalisePayout(p) {
  if (!p) return null;
  return {
    id: p.id,
    status: lower(p.status),
    statusDetail: p.status_detail || null,
    currency: String(p.currency || '').toUpperCase(),
    failure: p.failure ? { code: p.failure.code || null, message: p.failure.message || null, nextStep: p.failure.next_step || null } : null,
    metadata: p.metadata || {},
  };
}

async function createPayout({ mode, idempotencyKey, payoutMethodId, quote, currency, metadata }) {
  const res = await client.post(
    '/payouts',
    {
      account_id: config.accountId(mode),
      amount: quote.amountMajor,
      payout_method_id: payoutMethodId,
      quote_token: quote.quoteToken,
      currency: lower(currency),
      speed: 'standard',
      metadata,
      notes: 'Hallos creator withdrawal',
    },
    { mode, idempotencyKey }
  );
  return normalisePayout(res);
}

async function retrievePayout(id, mode) {
  return normalisePayout(await client.get(`/payouts/${encodeURIComponent(id)}`, { mode, query: { account_id: config.accountId(mode) } }));
}

module.exports = {
  checkoutBody,
  createCheckout,
  normalisePayment,
  retrievePayment,
  listPaidPayments,
  testConnection,
  refundPayment,
  retrieveRefund,
  retrieveWebhook,
  nigerianBankPayoutMethods,
  payoutRequiredFields,
  createPayoutMethod,
  createPayoutQuote,
  createPayout,
  retrievePayout,
  normalisePayout,
};
