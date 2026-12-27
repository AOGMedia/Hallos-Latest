/**
 * Payment attempts: every checkout from the moment it opens (see
 * utils/ensurePaymentGateways.js for the table).
 *
 * For Whop this is the record settlement trusts: what the buyer was charged,
 * what the item costs, who bought what, and what to do once paid. The gateway
 * only has to confirm that money for exactly that amount arrived.
 *
 * For Paystack and Stripe it's bookkeeping for analytics (conversion, time to
 * pay): written best effort, so a problem here can never block their payments.
 *
 * Statuses: initiated → redirected → succeeded | failed | abandoned | amount_mismatch,
 * and later refunded, partially_refunded or disputed.
 */
const sequelize = require('../config/db');
const { isPaymentGatewaysReady } = require('../utils/ensurePaymentGateways');

const STATUSES = new Set([
  'initiated', 'redirected', 'pending', 'succeeded', 'failed', 'abandoned', 'amount_mismatch', 'refunded', 'partially_refunded', 'disputed',
]);
const FINAL = new Set(['succeeded', 'refunded', 'partially_refunded', 'disputed', 'amount_mismatch']);

const select = (sql, replacements = {}, transaction) =>
  sequelize.query(sql, { replacements, transaction, type: sequelize.QueryTypes.SELECT });

const isReady = () => isPaymentGatewaysReady();

function shape(row) {
  if (!row) return null;
  return {
    id: row.id,
    reference: row.reference,
    gateway: row.gateway,
    mode: row.mode,
    kind: row.kind,
    userId: row.user_id == null ? null : Number(row.user_id),
    contentType: row.content_type,
    contentId: row.content_id,
    title: row.title,
    currency: row.currency,
    amountMinor: Number(row.amount_minor),
    buyerFeeMinor: Number(row.buyer_fee_minor),
    chargeMinor: Number(row.charge_minor),
    status: row.status,
    providerCheckoutId: row.provider_checkout_id,
    providerPaymentId: row.provider_payment_id,
    providerFeeMinor: row.provider_fee_minor == null ? null : Number(row.provider_fee_minor),
    failureCode: row.failure_code,
    failureMessage: row.failure_message,
    settledVia: row.settled_via,
    failoverFrom: row.failover_from,
    metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata || {},
    checks: Number(row.checks || 0),
    createdAt: row.created_at,
    succeededAt: row.succeeded_at,
  };
}

/**
 * Opens an attempt. Throws if it can't be stored: a Whop checkout must never
 * start without the record that settles it.
 */
async function create({ reference, gateway, mode = 'live', kind, userId = null, contentType = null, contentId = null, title = null, currency, amountMinor, buyerFeeMinor = 0, chargeMinor, metadata = {}, failoverFrom = null }) {
  if (!isReady()) throw new Error('Payment attempts aren’t available right now.');
  const [row] = await select(
    `INSERT INTO payment_attempts
       (reference, gateway, mode, kind, user_id, content_type, content_id, title, currency, amount_minor, buyer_fee_minor, charge_minor, metadata, failover_from)
     VALUES (:reference, :gateway, :mode, :kind, :userId, :contentType, :contentId, :title, :currency, :amountMinor, :buyerFeeMinor, :chargeMinor, CAST(:metadata AS jsonb), :failoverFrom)
     RETURNING *`,
    {
      reference,
      gateway,
      mode,
      kind,
      userId,
      contentType,
      contentId: contentId == null ? null : String(contentId),
      title: title ? String(title).slice(0, 255) : null,
      currency: String(currency).toUpperCase(),
      amountMinor: Math.round(amountMinor),
      buyerFeeMinor: Math.round(buyerFeeMinor),
      chargeMinor: Math.round(chargeMinor ?? amountMinor + buyerFeeMinor),
      metadata: JSON.stringify(metadata || {}),
      failoverFrom,
    }
  );
  return shape(row);
}

/** Best-effort record for Paystack/Stripe checkouts (analytics). Never throws. */
async function track(input) {
  if (!isReady() || !input?.reference) return null;
  try {
    const [row] = await select(
      `INSERT INTO payment_attempts
         (reference, gateway, mode, kind, user_id, content_type, content_id, title, currency, amount_minor, buyer_fee_minor, charge_minor, metadata, status, redirected_at, failover_from)
       VALUES (:reference, :gateway, :mode, :kind, :userId, :contentType, :contentId, :title, :currency, :amountMinor, 0, :amountMinor, '{}'::jsonb, 'redirected', NOW(), :failoverFrom)
       ON CONFLICT (reference) DO NOTHING RETURNING id`,
      {
        reference: String(input.reference),
        gateway: input.gateway,
        mode: input.mode || 'live',
        kind: input.kind,
        userId: input.userId ?? null,
        contentType: input.contentType ?? null,
        contentId: input.contentId == null ? null : String(input.contentId),
        title: input.title ? String(input.title).slice(0, 255) : null,
        currency: String(input.currency || 'NGN').toUpperCase(),
        amountMinor: Math.round(Number(input.amountMinor) || 0),
        failoverFrom: input.failoverFrom ?? null,
      }
    );
    return row?.id ?? null;
  } catch (error) {
    console.error('[Payment attempts] Could not record a checkout (analytics only):', error.message);
    return null;
  }
}

async function find(reference, transaction) {
  if (!isReady() || !reference) return null;
  const [row] = await select('SELECT * FROM payment_attempts WHERE reference = :reference', { reference: String(reference) }, transaction);
  return shape(row);
}

/** Locks the attempt row for the rest of the transaction (settlement runs one at a time per payment). */
async function lock(reference, transaction) {
  const [row] = await select('SELECT * FROM payment_attempts WHERE reference = :reference FOR UPDATE', { reference: String(reference) }, transaction);
  return shape(row);
}

async function findByProviderPayment(gateway, providerPaymentId) {
  if (!isReady() || !providerPaymentId) return null;
  const [row] = await select('SELECT * FROM payment_attempts WHERE gateway = :gateway AND provider_payment_id = :id LIMIT 1', { gateway, id: providerPaymentId });
  return shape(row);
}

async function findByProviderCheckout(gateway, providerCheckoutId) {
  if (!isReady() || !providerCheckoutId) return null;
  const [row] = await select('SELECT * FROM payment_attempts WHERE gateway = :gateway AND provider_checkout_id = :id LIMIT 1', { gateway, id: providerCheckoutId });
  return shape(row);
}

/** Only the Whop gateway's attempts route verification; anything else returns null. */
async function findWhop(reference) {
  const attempt = await find(reference);
  return attempt && attempt.gateway === 'whop' ? attempt : null;
}

const COLUMNS = {
  status: 'status',
  providerCheckoutId: 'provider_checkout_id',
  providerPaymentId: 'provider_payment_id',
  providerFeeMinor: 'provider_fee_minor',
  failureCode: 'failure_code',
  failureMessage: 'failure_message',
  settledVia: 'settled_via',
};

/** Updates the given fields. Status changes never move a settled attempt backwards. */
async function update(reference, patch, transaction) {
  if (!isReady() || !reference) return null;
  const sets = [];
  const replacements = { reference: String(reference) };
  for (const [field, column] of Object.entries(COLUMNS)) {
    if (patch[field] === undefined) continue;
    if (field === 'status' && !STATUSES.has(patch.status)) throw new Error(`Unknown attempt status ${patch.status}`);
    sets.push(`${column} = :${field}`);
    replacements[field] = field === 'failureMessage' && patch[field] ? String(patch[field]).slice(0, 1000) : patch[field];
  }
  if (patch.status === 'succeeded') sets.push('succeeded_at = COALESCE(succeeded_at, NOW())');
  if (patch.status === 'redirected') sets.push('redirected_at = COALESCE(redirected_at, NOW())');
  if (patch.checked) sets.push('checks = checks + 1', 'last_checked_at = NOW()');
  if (!sets.length) return find(reference, transaction);
  sets.push('updated_at = NOW()');
  const guard =
    patch.status && !FINAL.has(patch.status) ? `AND status NOT IN (${[...FINAL].map((s) => `'${s}'`).join(', ')})` : '';
  const [row] = await select(`UPDATE payment_attempts SET ${sets.join(', ')} WHERE reference = :reference ${guard} RETURNING *`, replacements, transaction);
  return shape(row) || find(reference, transaction);
}

/** Marks a Paystack/Stripe attempt paid (analytics). Never throws. */
async function markPaid(reference, via = 'gateway') {
  if (!isReady() || !reference) return;
  try {
    await sequelize.query(
      `UPDATE payment_attempts SET status = 'succeeded', settled_via = COALESCE(settled_via, :via), succeeded_at = COALESCE(succeeded_at, NOW()), updated_at = NOW()
        WHERE reference = :reference AND status IN ('initiated', 'redirected', 'pending', 'failed', 'abandoned')`,
      { replacements: { reference: String(reference), via } }
    );
  } catch (error) {
    console.error('[Payment attempts] Could not mark a payment paid (analytics only):', error.message);
  }
}

/** Open Whop attempts old enough to check again (the reconciler). */
async function staleWhop({ olderThanMinutes = 10, newerThanHours = 72, limit = 50 } = {}) {
  if (!isReady()) return [];
  const rows = await select(
    `SELECT * FROM payment_attempts
      WHERE gateway = 'whop' AND status IN ('initiated', 'redirected', 'pending')
        AND created_at < NOW() - make_interval(mins => :older) AND created_at > NOW() - make_interval(hours => :newer)
        AND (last_checked_at IS NULL OR last_checked_at < NOW() - make_interval(mins => LEAST(60, 5 * (checks + 1))))
      ORDER BY created_at ASC LIMIT :limit`,
    { older: olderThanMinutes, newer: newerThanHours, limit }
  );
  return rows.map(shape);
}

/** Whop attempts that were never paid within the window: closed as abandoned. */
async function abandonExpiredWhop({ hours = 72 } = {}) {
  if (!isReady()) return 0;
  const [, meta] = await sequelize.query(
    `UPDATE payment_attempts SET status = 'abandoned', updated_at = NOW()
      WHERE gateway = 'whop' AND status IN ('initiated', 'redirected') AND created_at < NOW() - make_interval(hours => :hours)`,
    { replacements: { hours } }
  );
  return meta?.rowCount ?? 0;
}

module.exports = {
  isReady,
  create,
  track,
  find,
  lock,
  findWhop,
  findByProviderPayment,
  findByProviderCheckout,
  update,
  markPaid,
  staleWhop,
  abandonExpiredWhop,
  STATUSES,
};
