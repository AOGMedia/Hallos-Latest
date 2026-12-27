/**
 * Payment analytics for the admin (Payments → Analytics), across Paystack,
 * Stripe and Whop.
 *
 * Built from payment_attempts (every checkout since it opened), so it can show
 * what sales totals can't: how many checkouts were opened and never paid, why
 * payments fail, how long paying takes, and how each gateway converts.
 * A Paystack or Stripe checkout counts as paid when its payment was recorded
 * (a purchase, a library item, a wallet credit or an event registration);
 * Whop checkouts carry their own settled status.
 *
 * Live payments only unless asked. Money is reported per currency, never added
 * across currencies. Results are cached for a minute.
 */
const sequelize = require('../config/db');
const attempts = require('./paymentAttemptService');

const RANGES = [1, 7, 30, 90, 365];
const CACHE_MS = 60 * 1000;
const cache = new Map();

const select = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });
const num = (value) => (value == null ? 0 : Number(value));
const money = (minor) => Math.round(num(minor)) / 100;
const rate = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/** SQL: true when the attempt's payment was paid (see the note at the top). */
const PAID = `(
  a.status IN ('succeeded', 'refunded', 'partially_refunded', 'disputed')
  OR (a.gateway <> 'whop' AND (
    EXISTS (SELECT 1 FROM purchases p WHERE p.payment_reference = a.reference)
    OR EXISTS (SELECT 1 FROM freebie_access fa WHERE fa.purchase_reference = a.reference)
    OR EXISTS (SELECT 1 FROM financial_transactions ft WHERE ft.reference = a.reference AND ft.transaction_type = 'credit')
    OR EXISTS (SELECT 1 FROM campaign_registrations cr WHERE cr.payment_reference = a.reference AND cr.payment_status = 'completed')
  ))
)`;

function window(days) {
  const d = RANGES.includes(Number(days)) ? Number(days) : 30;
  const to = new Date();
  const from = new Date(to.getTime() - d * 86400000);
  const prevFrom = new Date(from.getTime() - d * 86400000);
  return { days: d, from, to, prevFrom };
}

async function totals({ from, to, gateway, live }) {
  const rows = await select(
    `WITH a AS (
       SELECT a.*, ${PAID} AS paid FROM payment_attempts a
        WHERE a.created_at >= :from AND a.created_at < :to
          ${live ? "AND a.mode = 'live'" : ''} ${gateway ? 'AND a.gateway = :gateway' : ''}
     )
     SELECT gateway, currency,
            COUNT(*)::int AS checkouts,
            COUNT(*) FILTER (WHERE redirected_at IS NOT NULL OR paid)::int AS redirected,
            COUNT(*) FILTER (WHERE paid)::int AS paid,
            COUNT(*) FILTER (WHERE status = 'failed' AND NOT paid)::int AS failed,
            COUNT(*) FILTER (WHERE status = 'abandoned' AND NOT paid)::int AS abandoned,
            COUNT(*) FILTER (WHERE status = 'amount_mismatch')::int AS mismatched,
            COUNT(*) FILTER (WHERE status IN ('initiated', 'redirected', 'pending') AND NOT paid)::int AS open,
            COUNT(*) FILTER (WHERE failover_from IS NOT NULL)::int AS failovers,
            COALESCE(SUM(charge_minor) FILTER (WHERE paid), 0)::bigint AS gross_minor,
            COALESCE(SUM(amount_minor) FILTER (WHERE paid), 0)::bigint AS price_minor,
            COALESCE(SUM(buyer_fee_minor) FILTER (WHERE paid), 0)::bigint AS buyer_fee_minor,
            COALESCE(SUM(provider_fee_minor) FILTER (WHERE paid), 0)::bigint AS provider_fee_minor,
            COUNT(*) FILTER (WHERE paid AND provider_fee_minor IS NOT NULL)::int AS fee_known
       FROM a GROUP BY gateway, currency ORDER BY gateway, currency`,
    { from, to, gateway }
  );
  return rows.map((r) => {
    const decided = num(r.checkouts) - num(r.open);
    return {
      gateway: r.gateway,
      currency: r.currency,
      checkouts: num(r.checkouts),
      redirected: num(r.redirected),
      paid: num(r.paid),
      failed: num(r.failed),
      abandoned: num(r.abandoned),
      mismatched: num(r.mismatched),
      open: num(r.open),
      failovers: num(r.failovers),
      conversionRate: rate(num(r.paid), decided),
      gross: money(r.gross_minor),
      price: money(r.price_minor),
      buyerFees: money(r.buyer_fee_minor),
      gatewayFees: r.fee_known > 0 ? money(r.provider_fee_minor) : null,
      averageOrder: num(r.paid) ? money(num(r.price_minor) / num(r.paid)) : null,
    };
  });
}

async function daily({ from, to, gateway, live }) {
  const rows = await select(
    `WITH a AS (
       SELECT a.*, ${PAID} AS paid FROM payment_attempts a
        WHERE a.created_at >= :from AND a.created_at < :to
          ${live ? "AND a.mode = 'live'" : ''} ${gateway ? 'AND a.gateway = :gateway' : ''}
     )
     SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, gateway, currency,
            COUNT(*)::int AS checkouts, COUNT(*) FILTER (WHERE paid)::int AS paid,
            COALESCE(SUM(amount_minor) FILTER (WHERE paid), 0)::bigint AS price_minor
       FROM a GROUP BY 1, 2, 3 ORDER BY 1`,
    { from, to, gateway }
  );
  return rows.map((r) => ({ day: r.day, gateway: r.gateway, currency: r.currency, checkouts: num(r.checkouts), paid: num(r.paid), revenue: money(r.price_minor) }));
}

async function failures({ from, to, gateway, live }) {
  const rows = await select(
    `SELECT gateway, COALESCE(failure_code, status) AS code, MAX(failure_message) AS example, COUNT(*)::int AS count
       FROM payment_attempts a
      WHERE created_at >= :from AND created_at < :to AND status IN ('failed', 'amount_mismatch')
        ${live ? "AND mode = 'live'" : ''} ${gateway ? 'AND gateway = :gateway' : ''}
      GROUP BY gateway, COALESCE(failure_code, status) ORDER BY count DESC LIMIT 12`,
    { from, to, gateway }
  );
  return rows.map((r) => ({ gateway: r.gateway, code: r.code, example: r.example, count: num(r.count) }));
}

async function speed({ from, to, gateway, live }) {
  const rows = await select(
    `SELECT gateway,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (succeeded_at - created_at))) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (succeeded_at - created_at))) AS p95,
            COUNT(*)::int AS count
       FROM payment_attempts
      WHERE succeeded_at IS NOT NULL AND created_at >= :from AND created_at < :to
        ${live ? "AND mode = 'live'" : ''} ${gateway ? 'AND gateway = :gateway' : ''}
      GROUP BY gateway`,
    { from, to, gateway }
  );
  return rows.map((r) => ({ gateway: r.gateway, medianSeconds: r.p50 == null ? null : Math.round(num(r.p50)), p95Seconds: r.p95 == null ? null : Math.round(num(r.p95)), count: num(r.count) }));
}

async function settledVia({ from, to, live }) {
  const rows = await select(
    `SELECT COALESCE(settled_via, 'unknown') AS via, COUNT(*)::int AS count FROM payment_attempts
      WHERE gateway = 'whop' AND status = 'succeeded' AND created_at >= :from AND created_at < :to ${live ? "AND mode = 'live'" : ''}
      GROUP BY 1 ORDER BY count DESC`,
    { from, to }
  );
  return rows.map((r) => ({ via: r.via, count: num(r.count) }));
}

async function refunds({ from, to }) {
  try {
    const rows = await select(
      `SELECT gateway, currency, status, COUNT(*)::int AS count, COALESCE(SUM(amount), 0) AS amount
         FROM payment_refunds WHERE created_at >= :from AND created_at < :to
        GROUP BY gateway, currency, status ORDER BY gateway, currency, status`,
      { from, to }
    );
    return rows.map((r) => ({ gateway: r.gateway, currency: r.currency, status: r.status, count: num(r.count), amount: num(r.amount) }));
  } catch {
    return [];
  }
}

async function disputes({ from, to }) {
  const rows = await select(
    `SELECT provider AS gateway, status, COUNT(*)::int AS count, COALESCE(SUM(amount_minor), 0)::bigint AS amount_minor,
            COUNT(*) FILTER (WHERE closed_at IS NULL)::int AS open
       FROM payment_disputes WHERE mode = 'live' AND created_at >= :from AND created_at < :to
      GROUP BY provider, status ORDER BY count DESC`,
    { from, to }
  );
  return rows.map((r) => ({ gateway: r.gateway, status: r.status, count: num(r.count), open: num(r.open), amount: money(r.amount_minor) }));
}

async function webhooks({ from, to }) {
  const [row] = await select(
    `SELECT COUNT(*)::int AS received,
            COUNT(*) FILTER (WHERE outcome = 'error')::int AS errors,
            COUNT(*) FILTER (WHERE deliveries > 1)::int AS retried,
            COUNT(*) FILTER (WHERE outcome = 'ignored_not_ours')::int AS not_ours,
            MAX(received_at) AS last_received
       FROM payment_webhook_events WHERE provider = 'whop' AND received_at >= :from AND received_at < :to`,
    { from, to }
  );
  return {
    received: num(row?.received),
    errors: num(row?.errors),
    retried: num(row?.retried),
    notOurs: num(row?.not_ours),
    lastReceivedAt: row?.last_received ?? null,
  };
}

async function switches({ from, to }) {
  const rows = await select(
    `SELECT c.key, c.from_value, c.to_value, c.note, c.created_at, u.firstname, u.lastname
       FROM payment_gateway_selection_changes c LEFT JOIN "Users" u ON u.id = c.changed_by
      WHERE c.created_at >= :from AND c.created_at < :to ORDER BY c.created_at`,
    { from, to }
  );
  return rows.map((r) => ({ key: r.key, from: r.from_value, to: r.to_value, note: r.note, at: r.created_at, by: [r.firstname, r.lastname].filter(Boolean).join(' ') || null }));
}

function compare(current, previous) {
  const key = (r) => `${r.gateway}:${r.currency}`;
  const before = new Map(previous.map((r) => [key(r), r]));
  return current.map((r) => {
    const p = before.get(key(r));
    return {
      ...r,
      previous: p ? { paid: p.paid, price: p.price, conversionRate: p.conversionRate } : null,
    };
  });
}

async function overview({ days, gateway = null, includeTest = false } = {}) {
  if (!attempts.isReady()) return { ready: false };
  const range = window(days);
  const g = ['paystack', 'stripe', 'whop'].includes(gateway) ? gateway : null;
  const live = !includeTest;
  const cacheKey = JSON.stringify({ d: range.days, g, live });
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const args = { from: range.from, to: range.to, gateway: g, live };
  const [current, previous, series, failing, timing, via, refundRows, disputeRows, hooks, changes] = await Promise.all([
    totals(args),
    totals({ ...args, from: range.prevFrom, to: range.from }),
    daily(args),
    failures(args),
    speed(args),
    settledVia(args),
    refunds(args),
    disputes(args),
    webhooks(args),
    switches(args),
  ]);

  const whop = require('../modules/whop');
  const value = {
    ready: true,
    days: range.days,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    includeTest,
    gateways: compare(current, previous),
    daily: series,
    failures: failing,
    speed: timing,
    whopSettledVia: via,
    refunds: refundRows,
    disputes: disputeRows,
    whopWebhooks: hooks,
    switches: changes,
    health: { whop: whop.client.health('live'), reconcile: whop.reconcile.status() },
    selection: {
      NGN: require('./gatewaySelectionService').checkoutGateway('NGN'),
      USD: require('./gatewaySelectionService').checkoutGateway('USD'),
      withdrawalsNGN: require('./gatewaySelectionService').withdrawalGateway('NGN'),
    },
  };
  cache.set(cacheKey, { at: Date.now(), value });
  return value;
}

/** Checkouts, newest first, for the analytics drill-down. */
async function listAttempts({ gateway, status, kind, page = 1, limit = 25, includeTest = false } = {}) {
  if (!attempts.isReady()) return { items: [], pagination: { page: 1, limit, total: 0, totalPages: 0 } };
  const size = Math.min(100, Math.max(1, Number(limit) || 25));
  const current = Math.max(1, Number(page) || 1);
  const where = [];
  const replacements = { limit: size, offset: (current - 1) * size };
  if (['paystack', 'stripe', 'whop'].includes(gateway)) {
    where.push('a.gateway = :gateway');
    replacements.gateway = gateway;
  }
  if (attempts.STATUSES.has(status)) {
    where.push('a.status = :status');
    replacements.status = status;
  }
  if (kind && /^[a-z_]{2,30}$/.test(kind)) {
    where.push('a.kind = :kind');
    replacements.kind = kind;
  }
  if (!includeTest) where.push("a.mode = 'live'");
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [count] = await select(`SELECT COUNT(*)::int AS total FROM payment_attempts a ${clause}`, replacements);
  const rows = await select(
    `SELECT a.*, ${PAID} AS paid, u.firstname, u.lastname, u.email
       FROM payment_attempts a LEFT JOIN "Users" u ON u.id = a.user_id
       ${clause} ORDER BY a.created_at DESC LIMIT :limit OFFSET :offset`,
    replacements
  );
  const total = num(count?.total);
  return {
    items: rows.map((r) => ({
      reference: r.reference,
      gateway: r.gateway,
      mode: r.mode,
      kind: r.kind,
      title: r.title,
      currency: r.currency,
      amount: money(r.amount_minor),
      buyerFee: money(r.buyer_fee_minor),
      charged: money(r.charge_minor),
      gatewayFee: r.provider_fee_minor == null ? null : money(r.provider_fee_minor),
      status: r.paid && r.gateway !== 'whop' && !['refunded', 'partially_refunded', 'disputed'].includes(r.status) ? 'succeeded' : r.status,
      failureCode: r.failure_code,
      failureMessage: r.failure_message,
      settledVia: r.settled_via,
      failoverFrom: r.failover_from,
      providerPaymentId: r.provider_payment_id,
      createdAt: r.created_at,
      succeededAt: r.succeeded_at,
      buyer: r.user_id ? { id: Number(r.user_id), name: [r.firstname, r.lastname].filter(Boolean).join(' ') || null, email: r.email } : null,
    })),
    pagination: { page: current, limit: size, total, totalPages: Math.ceil(total / size) },
  };
}

async function listDisputes({ status = 'open' } = {}) {
  const where = status === 'open' ? 'WHERE d.closed_at IS NULL' : status === 'closed' ? 'WHERE d.closed_at IS NOT NULL' : '';
  const rows = await select(
    `SELECT d.*, a.title, a.user_id, a.kind, u.firstname, u.lastname, u.email
       FROM payment_disputes d
       LEFT JOIN payment_attempts a ON a.reference = d.reference
       LEFT JOIN "Users" u ON u.id = a.user_id
       ${where} ORDER BY d.closed_at IS NULL DESC, d.evidence_due_at ASC NULLS LAST, d.created_at DESC LIMIT 200`
  );
  return rows.map((r) => ({
    id: r.id,
    gateway: r.provider,
    mode: r.mode,
    status: r.status,
    reason: r.reason,
    amount: r.amount_minor == null ? null : money(r.amount_minor),
    currency: r.currency,
    feeCharged: r.fee_charged,
    evidenceDueAt: r.evidence_due_at,
    reference: r.reference,
    providerPaymentId: r.provider_payment_id,
    title: r.title,
    kind: r.kind,
    buyer: r.user_id ? { id: Number(r.user_id), name: [r.firstname, r.lastname].filter(Boolean).join(' ') || null, email: r.email } : null,
    createdAt: r.created_at,
    closedAt: r.closed_at,
  }));
}

module.exports = { overview, listAttempts, listDisputes, RANGES };
