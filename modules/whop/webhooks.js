/**
 * POST /api/webhooks/whop: Whop's signed events.
 *
 *  1. The signature is checked against the live and the sandbox secret (raw
 *     body, five-minute window); the one that matches decides the mode.
 *  2. Each delivery is recorded by its webhook-id. A delivery already handled
 *     answers 200 at once, so Whop's retries and duplicates do nothing.
 *  3. Nothing in the body is trusted for money: payments, refunds and payouts
 *     are fetched fresh from Whop by id before anything changes. Events can
 *     arrive in any order; each one reads the current state.
 *  4. A failure answers 500, so Whop retries (for about three days). The
 *     5-minute reconciler settles anything still open after that.
 *
 * Events: payment.succeeded / payment.failed / payment.pending (settle or mark the
 * checkout), refund.created / refund.updated, dispute.created / dispute.updated /
 * dispute_alert.created, payout.created / payout.updated / payout.reversed.
 */
const sequelize = require('../../config/db');
const gatewayMode = require('../../services/gatewayModeService');
const attempts = require('../../services/paymentAttemptService');
const config = require('./config');
const { verify, WebhookSignatureError } = require('./signature');

const select = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });

// A small per-address limit: Whop sends from a handful of servers; floods are someone else.
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 300;
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now - entry.start > WINDOW_MS) {
    hits.set(ip, { start: now, count: 1 });
    if (hits.size > 5000) for (const [key, value] of hits) if (now - value.start > WINDOW_MS) hits.delete(key);
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_PER_WINDOW;
}

function alert(key, title, lines) {
  try {
    require('../../services/staffAlertService').notify(key, { title, lines });
  } catch {
    // alerts never break webhooks
  }
}

/** Records the delivery. Returns { duplicate } when it was already handled. */
async function claim({ id, type, mode, resourceId }) {
  const [row] = await select(
    `INSERT INTO payment_webhook_events (provider, event_id, type, mode, resource_id)
     VALUES ('whop', :id, :type, :mode, :resourceId)
     ON CONFLICT (provider, event_id) DO UPDATE SET deliveries = payment_webhook_events.deliveries + 1
     RETURNING processed_at, outcome, deliveries`,
    { id, type: String(type).slice(0, 80), mode, resourceId: resourceId ? String(resourceId).slice(0, 255) : null }
  );
  return { duplicate: Boolean(row?.processed_at) && row.outcome !== 'error' };
}

async function finish(id, outcome, error = null) {
  await sequelize.query(
    "UPDATE payment_webhook_events SET processed_at = NOW(), outcome = :outcome, error = :error WHERE provider = 'whop' AND event_id = :id",
    { replacements: { id, outcome, error: error ? String(error).slice(0, 2000) : null } }
  );
}

// --- Payments ------------------------------------------------------------------------

/** Our checkout for a Whop payment object: by our reference, then by checkout or payment id. */
async function attemptFor(data) {
  const reference = data?.metadata?.reference;
  if (reference) {
    const attempt = await attempts.findWhop(reference);
    if (attempt) return attempt;
  }
  if (data?.id) {
    const byPayment = await attempts.findByProviderPayment('whop', data.id);
    if (byPayment) return byPayment;
  }
  const checkoutId = data?.checkout_configuration_id || data?.checkout_configuration?.id;
  if (checkoutId) return attempts.findByProviderCheckout('whop', checkoutId);
  return null;
}

async function onPayment(data) {
  const attempt = await attemptFor(data);
  // Other integrations on the same Whop account send events too: not ours, nothing to do.
  if (!attempt) return 'ignored_not_ours';
  const outcome = await require('./checkout').confirm(attempt.reference, { paymentId: data?.id, via: 'webhook' });
  return `payment_${outcome.status}`;
}

// --- Refunds -------------------------------------------------------------------------

async function onRefund(data) {
  const paymentId = data?.payment?.id || data?.payment_id;
  if (!paymentId) return 'ignored_no_payment';
  const attempt = await attempts.findByProviderPayment('whop', paymentId);
  if (!attempt) return 'ignored_not_ours';
  const payment = await require('./api').retrievePayment(paymentId, attempt.mode);
  const full = payment.totalMinor != null && payment.refundedMinor >= payment.totalMinor;
  if (payment.refundedMinor > 0) await attempts.update(attempt.reference, { status: full ? 'refunded' : 'partially_refunded' });

  // A refund Hallos started is already being recorded by the refunds screen. One
  // made in the Whop dashboard isn't: staff must reverse it in Hallos too.
  const [hallosRefund] = await select(
    "SELECT id FROM payment_refunds WHERE payment_reference = :ref AND status <> 'failed' LIMIT 1",
    { ref: attempt.reference }
  ).catch(() => []);
  if (!hallosRefund && attempt.mode === 'live') {
    alert('payments.problem', 'A Whop payment was refunded outside Hallos', [
      `Reference: ${attempt.reference}`,
      `Whop payment: ${paymentId}`,
      `Refunded: ${attempt.currency} ${(payment.refundedMinor / 100).toLocaleString('en-US')}`,
      'Access and creator earnings are unchanged in Hallos. Reverse them from Payments → Refunds if this refund was intended.',
    ]);
  }
  return full ? 'refunded' : 'partially_refunded';
}

// --- Disputes ------------------------------------------------------------------------

async function onDispute(type, data, mode) {
  const disputeId = data?.id;
  const paymentId = data?.payment?.id || data?.payment_id || null;
  const attempt = paymentId ? await attempts.findByProviderPayment('whop', paymentId) : null;
  const status = String(data?.status || (type === 'dispute_alert.created' ? 'alert' : 'open')).toLowerCase();
  const currency = String(data?.currency || attempt?.currency || '').toUpperCase() || null;
  const amountMinor = data?.amount != null ? Math.round(Number(data.amount) * 100) : null;
  if (disputeId) {
    await sequelize.query(
      `INSERT INTO payment_disputes (id, provider, mode, provider_payment_id, reference, status, reason, amount_minor, currency, fee_charged, evidence_due_at, closed_at)
       VALUES (:id, 'whop', :mode, :paymentId, :reference, :status, :reason, :amount, :currency, :fee, :due, CASE WHEN :closed THEN NOW() ELSE NULL END)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, reason = COALESCE(EXCLUDED.reason, payment_disputes.reason),
         fee_charged = EXCLUDED.fee_charged, evidence_due_at = COALESCE(EXCLUDED.evidence_due_at, payment_disputes.evidence_due_at),
         reference = COALESCE(payment_disputes.reference, EXCLUDED.reference), updated_at = NOW(),
         closed_at = CASE WHEN :closed THEN COALESCE(payment_disputes.closed_at, NOW()) ELSE NULL END`,
      {
        replacements: {
          id: String(disputeId).slice(0, 255),
          mode,
          paymentId,
          reference: attempt?.reference ?? null,
          status: status.slice(0, 40),
          reason: data?.reason ? String(data.reason).slice(0, 80) : null,
          amount: Number.isFinite(amountMinor) ? amountMinor : null,
          currency,
          fee: Boolean(data?.fee_charged),
          due: data?.evidence_due_at || null,
          closed: ['won', 'lost', 'closed', 'warning_closed', 'prevented'].includes(status),
        },
      }
    );
  }
  if (attempt) await attempts.update(attempt.reference, { status: 'disputed' });
  if (mode === 'live' && (type === 'dispute.created' || type === 'dispute_alert.created' || status === 'lost')) {
    alert('payments.dispute', status === 'lost' ? 'A Whop dispute was lost' : 'A buyer disputed a Whop payment', [
      `Dispute: ${disputeId || 'alert'} (${status})`,
      attempt ? `Reference: ${attempt.reference}` : `Whop payment: ${paymentId || 'unknown'}`,
      amountMinor != null ? `Amount: ${currency} ${(amountMinor / 100).toLocaleString('en-US')}` : null,
      data?.evidence_due_at ? `Evidence due: ${new Date(data.evidence_due_at).toUTCString()}` : null,
      status === 'lost' ? 'Whop has reversed the payment. Reverse the creator’s earnings from Payments → Refunds.' : 'Respond with evidence in the Whop dashboard before the deadline.',
    ].filter(Boolean));
  }
  return `dispute_${status}`;
}

// --- Payouts (withdrawals sent through Whop) ------------------------------------------

async function onPayout(data, mode) {
  if (!data?.id) return 'ignored_no_payout';
  return require('./payouts').syncFromWhop(data.id, mode);
}

// --- The endpoint ---------------------------------------------------------------------

async function route(type, data, mode) {
  if (type.startsWith('payment.')) return onPayment(data);
  if (type.startsWith('refund.')) return onRefund(data);
  if (type.startsWith('dispute')) return onDispute(type, data, mode);
  if (type.startsWith('payout.')) return onPayout(data, mode);
  return 'ignored_type';
}

async function handle(req, res) {
  const ip = req.ip || 'unknown';
  if (limited(ip)) return res.status(429).send('Too many requests');

  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : typeof req.body === 'string' ? req.body : '';
  let signed;
  try {
    signed = verify({
      rawBody,
      headers: req.headers,
      secrets: [
        { mode: 'live', secret: config.webhookSecret('live') },
        { mode: 'test', secret: config.webhookSecret('test') },
      ],
    });
  } catch (error) {
    if (error instanceof WebhookSignatureError) {
      console.warn(`[Whop webhook] Rejected from ${ip}: ${error.message}`);
      return res.status(400).send('Invalid signature');
    }
    throw error;
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return res.status(400).send('Invalid JSON');
  }
  const type = String(event?.type || '');
  const data = event?.data || {};
  if (!attempts.isReady()) return res.status(503).send('Not ready');

  const { duplicate } = await claim({ id: signed.id, type, mode: signed.mode, resourceId: data?.id });
  if (duplicate) return res.status(200).json({ received: true, duplicate: true });

  try {
    const outcome = await gatewayMode.runFixed('whop', signed.mode, () => route(type, data, signed.mode));
    await finish(signed.id, outcome);
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error(`[Whop webhook] ${type} ${signed.id} failed:`, error.message);
    await finish(signed.id, 'error', error.message).catch(() => {});
    return res.status(500).send('Webhook processing error');
  }
}

module.exports = { handle, route };
