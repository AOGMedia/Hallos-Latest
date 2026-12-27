/**
 * Whop checkouts: opening one, and confirming it was paid.
 *
 * Opening: a payment_attempts row is written first (what's being bought, the
 * price, the buyer's fee, the total, and everything settlement needs), then a
 * Whop checkout configuration is created for exactly that total, carrying our
 * reference in its metadata and redirect link. If the attempt can't be stored,
 * no checkout opens.
 *
 * Confirming (from the webhook, the buyer's return page, the reconciler or
 * staff): the payment is always fetched fresh from Whop by id. It counts only
 * if Whop says it's paid, it belongs to this attempt (our reference in its
 * metadata, or our checkout configuration), its currency matches, and it covers
 * the full total. Then the right settlement runs (settle.js) under a per-reference
 * lock, so a webhook and a return page arriving together settle once.
 */
const crypto = require('crypto');
const sequelize = require('../../config/db');
const attempts = require('../../services/paymentAttemptService');
const config = require('./config');
const api = require('./api');
const { buyerFee } = require('./fees');
const { WhopApiError } = require('./client');

const clientUrl = () => String(process.env.CLIENT_URL || 'https://hallos.net').replace(/\/+$/, '');

function currentMode() {
  return require('../../services/gatewayModeService').modeFor('whop');
}

/** Our references for Whop checkouts that have no reference of their own yet. */
const newReference = (prefix = 'whp') => `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

/** Adds our parameters to a return link (Whop appends payment and status itself). */
function withParams(url, params) {
  const target = new URL(url, clientUrl());
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') target.searchParams.set(key, String(value));
  }
  return target.toString();
}

/**
 * Opens a Whop checkout. Call inside the buyer's checkout context
 * (gatewayModeService.runCheckout) so test accounts use the sandbox.
 *
 * input: { kind, reference?, userId, title, currency, amountMinor, contentType?, contentId?,
 *          metadata (stored server-side for settlement), returnUrl, returnParams?, whopMetadata?, failoverFrom? }
 */
async function start(input) {
  const mode = config.modeOf(input.mode || currentMode());
  if (!config.canCharge(mode)) {
    throw new WhopApiError(
      mode === 'test' ? 'Whop sandbox payments aren’t set up on the server yet.' : 'Whop payments aren’t set up on the server yet.',
      { definite: true, status: 503, code: 'not_configured' }
    );
  }
  if (!attempts.isReady()) throw new WhopApiError('Payments are unavailable right now. Please try again shortly.', { definite: true, status: 503 });

  const currency = String(input.currency).toUpperCase();
  const amountMinor = Math.round(Number(input.amountMinor));
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) throw new WhopApiError('This amount can’t be paid by card.', { definite: true, status: 400 });
  const fee = buyerFee(amountMinor, currency);
  const reference = input.reference || newReference();

  const attempt = await attempts.create({
    reference,
    gateway: 'whop',
    mode,
    kind: input.kind,
    userId: input.userId ?? null,
    contentType: input.contentType ?? null,
    contentId: input.contentId ?? null,
    title: input.title,
    currency,
    amountMinor,
    buyerFeeMinor: fee.feeMinor,
    chargeMinor: fee.totalMinor,
    metadata: input.metadata || {},
    failoverFrom: input.failoverFrom ?? null,
  });

  const redirectUrl = withParams(input.returnUrl || `${clientUrl()}/payments/verify`, {
    ...(input.returnParams || {}),
    gateway: 'whop',
    reference,
    currency,
  });

  try {
    const checkout = await api.createCheckout({
      mode,
      idempotencyKey: `hallos-checkout-${attempt.id}`,
      title: input.title,
      currency,
      chargeMinor: fee.totalMinor,
      kind: input.kind,
      redirectUrl,
      metadata: {
        reference,
        kind: input.kind,
        userId: input.userId ?? '',
        source: 'hallos',
        ...(input.whopMetadata || {}),
      },
    });
    await attempts.update(reference, { providerCheckoutId: checkout.id, status: 'redirected' });
    return {
      gateway: 'whop',
      reference,
      checkoutConfigurationId: checkout.id,
      planId: checkout.planId,
      checkoutUrl: checkout.purchaseUrl,
      returnUrl: redirectUrl,
      environment: mode === 'test' ? 'sandbox' : 'production',
      currency,
      amountMinor,
      buyerFeeMinor: fee.feeMinor,
      chargeMinor: fee.totalMinor,
      amount: amountMinor / 100,
      buyerFee: fee.feeMinor / 100,
      total: fee.totalMinor / 100,
    };
  } catch (error) {
    await attempts.update(reference, { status: 'failed', failureCode: error.code || 'checkout_failed', failureMessage: error.message }).catch(() => {});
    throw error;
  }
}

// --- Confirming --------------------------------------------------------------------------

const belongs = (attempt, payment) =>
  payment.metadata?.reference === attempt.reference ||
  (attempt.providerCheckoutId && payment.checkoutConfigurationId === attempt.providerCheckoutId);

/** Looks for this attempt's payment among recent Whop payments (when we don't have its id yet). */
async function findPayment(attempt) {
  const since = new Date(new Date(attempt.createdAt).getTime() - 5 * 60 * 1000);
  const payments = await api.listPaidPayments({ mode: attempt.mode, since, max: 500 });
  return payments.find((p) => belongs(attempt, p)) || null;
}

function alertProblem(title, lines) {
  try {
    require('../../services/staffAlertService').notify('payments.problem', { title, lines });
  } catch {
    // alerts never break payments
  }
}

/**
 * Confirms a Whop attempt and settles it if paid.
 * Returns { status: 'succeeded' | 'pending' | 'failed' | 'not_found', attempt, result?, message?, already? }.
 * `paymentId`: Whop's pay_… id if known (from the webhook or the return link).
 * `via`: webhook | verify | reconcile | staff.
 */
async function confirm(reference, { paymentId = null, via = 'verify' } = {}) {
  let attempt = await attempts.findWhop(reference);
  if (!attempt) return { status: 'not_found' };
  if (attempt.status === 'succeeded') return { status: 'succeeded', attempt, already: true };
  if (['amount_mismatch', 'refunded', 'partially_refunded', 'disputed'].includes(attempt.status)) {
    return { status: 'failed', attempt, message: 'This payment can’t be completed. Contact support if you were charged.' };
  }

  let payment = null;
  const id = paymentId && /^pay_[A-Za-z0-9]+$/.test(String(paymentId)) ? String(paymentId) : attempt.providerPaymentId;
  if (id) {
    payment = await api.retrievePayment(id, attempt.mode);
  } else if (via !== 'verify') {
    // Searching Whop's payment list is for the reconciler and staff. A return
    // page polling without a payment id waits for the webhook instead, so a
    // buyer's page can't make Hallos page through Whop every few seconds.
    payment = await findPayment(attempt);
  }
  await attempts.update(reference, { checked: true });
  if (!payment) return { status: 'pending', attempt };

  if (!belongs(attempt, payment)) {
    console.warn(`[Whop] Payment ${payment.id} doesn’t belong to ${reference}; ignored.`);
    return { status: 'pending', attempt };
  }
  if (!attempt.providerPaymentId) await attempts.update(reference, { providerPaymentId: payment.id });

  if (payment.failed) {
    await attempts.update(reference, {
      status: 'failed',
      failureCode: payment.declineCode || payment.substatus || 'failed',
      failureMessage: payment.failureMessage || 'The payment didn’t go through.',
    });
    return { status: 'failed', attempt, message: payment.failureMessage || 'The payment didn’t go through.' };
  }
  if (!payment.paid) return { status: 'pending', attempt };

  if (payment.currency !== attempt.currency || payment.totalMinor == null || payment.totalMinor < attempt.chargeMinor) {
    await attempts.update(reference, {
      status: 'amount_mismatch',
      providerPaymentId: payment.id,
      failureCode: 'amount_mismatch',
      failureMessage: `Expected ${attempt.currency} ${attempt.chargeMinor / 100}, Whop says ${payment.currency} ${(payment.totalMinor ?? 0) / 100}.`,
    });
    alertProblem('A Whop payment arrived for the wrong amount', [
      `Reference: ${reference}`,
      `Whop payment: ${payment.id}`,
      `Expected: ${attempt.currency} ${(attempt.chargeMinor / 100).toLocaleString('en-US')}`,
      `Received: ${payment.currency} ${((payment.totalMinor ?? 0) / 100).toLocaleString('en-US')}`,
      'Nothing was unlocked or credited. Refund it from the Whop dashboard or settle it by hand.',
    ]);
    return { status: 'failed', attempt, message: 'The amount paid doesn’t match the price. Nothing was charged twice; support has been told.' };
  }

  // One settlement per reference at a time, across requests and servers.
  return sequelize.transaction(async (lockTransaction) => {
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `whop:${reference}` }, transaction: lockTransaction });
    attempt = await attempts.find(reference);
    if (attempt.status === 'succeeded') return { status: 'succeeded', attempt, already: true };
    const result = await require('./settle').settle(attempt, payment);
    attempt = await attempts.update(reference, {
      status: 'succeeded',
      providerPaymentId: payment.id,
      providerFeeMinor: payment.feeMinor,
      settledVia: via,
    });
    return { status: 'succeeded', attempt, result };
  });
}

module.exports = { start, confirm, newReference, withParams, findPayment };
