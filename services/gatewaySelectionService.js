/**
 * Which gateway serves each currency, which one pays out withdrawals, and
 * whether checkouts fail over when the chosen gateway is down. Super admins
 * change these in the admin; every change is recorded with who, when and why.
 *
 *   checkout_ngn    paystack (default) | whop
 *   checkout_usd    stripe (default)   | whop
 *   withdrawal_ngn  paystack (default) | whop
 *   failover        off (default)      | on
 *
 * Rules that keep money safe:
 *   - A change affects new checkouts only. Every payment remembers the gateway
 *     it was made on, and verification, refunds and reconciliation always use
 *     that, never the current setting.
 *   - Switching to Whop is refused unless Whop is fully set up on the server
 *     and answers a live test call (for withdrawals: unless Whop says it can
 *     pay out to Nigerian bank accounts).
 *   - If storage isn't available, the defaults apply: exactly the behaviour
 *     before Whop existed.
 *
 * Reads are synchronous from memory, refreshed by traffic at most every 30
 * seconds and immediately on change.
 */
const sequelize = require('../config/db');

class GatewaySelectionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const DEFAULTS = { checkout_ngn: 'paystack', checkout_usd: 'stripe', withdrawal_ngn: 'paystack', failover: 'off' };
const OPTIONS = {
  checkout_ngn: ['paystack', 'whop'],
  checkout_usd: ['stripe', 'whop'],
  withdrawal_ngn: ['paystack', 'whop'],
  failover: ['off', 'on'],
};
const LABELS = { paystack: 'Paystack', stripe: 'Stripe', whop: 'Whop', on: 'On', off: 'Off' };
const KEY_LABELS = {
  checkout_ngn: 'Naira payments',
  checkout_usd: 'Dollar payments',
  withdrawal_ngn: 'Naira withdrawals',
  failover: 'Failover',
};
const MAX_AGE_MS = 30 * 1000;

let values = { ...DEFAULTS };
let ready = false;
let loadedAt = 0;
let loading = null;

async function load() {
  const [rows] = await sequelize.query('SELECT key, value FROM payment_gateway_selection');
  const next = { ...DEFAULTS };
  for (const row of rows) {
    if (OPTIONS[row.key]?.includes(row.value)) next[row.key] = row.value;
  }
  values = next;
  loadedAt = Date.now();
}

function refreshIfStale() {
  if (!ready || loading || Date.now() - loadedAt < MAX_AGE_MS) return;
  loading = load()
    .catch((error) => console.error('[Gateway selection] Refresh failed; keeping the last known settings:', error.message))
    .finally(() => {
      loading = null;
    });
}

async function start() {
  await load();
  ready = true;
  const nonDefault = Object.keys(DEFAULTS).filter((k) => values[k] !== DEFAULTS[k]);
  if (nonDefault.length) console.log(`[Gateway selection] ${nonDefault.map((k) => `${k}=${values[k]}`).join(', ')}`);
}

function value(key) {
  refreshIfStale();
  return values[key] ?? DEFAULTS[key];
}

/** The gateway new checkouts in this currency use. */
function checkoutGateway(currency) {
  const c = String(currency || '').toUpperCase();
  if (c === 'NGN') return value('checkout_ngn');
  if (c === 'USD') return value('checkout_usd');
  return null;
}

/** The gateway that would serve the currency with Whop switched off (the fallback). */
const defaultGateway = (currency) => (String(currency || '').toUpperCase() === 'USD' ? 'stripe' : 'paystack');

/** The gateway new withdrawals in this currency are paid out through. */
function withdrawalGateway(currency) {
  const c = String(currency || '').toUpperCase();
  if (c === 'NGN') return value('withdrawal_ngn');
  if (c === 'USD') return 'stripe';
  return null;
}

const failoverEnabled = () => value('failover') === 'on';

/** Where a checkout goes if `gateway` is down for `currency`, or null when failover is off or impossible. */
function failoverGateway(currency, gateway) {
  if (!failoverEnabled()) return null;
  if (gateway === 'whop') return defaultGateway(currency);
  const whop = require('../modules/whop/config');
  return whop.canCharge('live') ? 'whop' : null;
}

/** True for errors that mean the gateway is unreachable or failing, as opposed to refusing this request. */
function isOutage(error) {
  if (!error) return false;
  if (error.name === 'WhopUnavailableError') return true;
  if (error.name === 'WhopApiError') return !error.definite;
  const status = error.response?.status ?? error.statusCode ?? error.status;
  if (status) return status >= 500 || status === 429;
  return ['ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.code) || error.type === 'StripeConnectionError';
}

/**
 * Runs a checkout on the chosen gateway for this currency; if that gateway is
 * down and failover is on, runs it once more on the other one.
 * `open(gateway, { failoverFrom })` must start the checkout and return its result.
 */
async function withFailover(currency, open) {
  const primary = checkoutGateway(currency);
  try {
    return await open(primary, { failoverFrom: null });
  } catch (error) {
    const fallback = isOutage(error) ? failoverGateway(currency, primary) : null;
    if (!fallback || fallback === primary) throw error;
    console.warn(`[Gateway selection] ${primary} is down (${error.message}); this ${currency} checkout fails over to ${fallback}.`);
    require('./staffAlertService').notify?.('payments.failover', {
      title: `${LABELS[primary]} is down: ${currency} checkouts are using ${LABELS[fallback]}`,
      lines: [`Error: ${String(error.message || 'Unknown').slice(0, 200)}`],
    });
    return open(fallback, { failoverFrom: primary });
  }
}

// --- Staff ---------------------------------------------------------------------------

async function whopReadiness() {
  const whop = require('../modules/whop/config');
  const live = whop.describe('live');
  const test = whop.describe('test');
  return { live, test, health: { live: require('../modules/whop/client').health('live'), test: require('../modules/whop/client').health('test') } };
}

async function getSettings() {
  if (!ready) throw new GatewaySelectionError(503, 'Gateway settings are unavailable right now. Check the server logs.');
  await load();
  const [changes] = await sequelize.query(
    `SELECT c.key, c.from_value, c.to_value, c.note, c.created_at, u.firstname, u.lastname
       FROM payment_gateway_selection_changes c LEFT JOIN "Users" u ON u.id = c.changed_by
      ORDER BY c.created_at DESC LIMIT 30`
  );
  const [updated] = await sequelize.query(
    `SELECT s.key, s.updated_at, u.firstname, u.lastname FROM payment_gateway_selection s LEFT JOIN "Users" u ON u.id = s.updated_by`
  );
  const name = (r) => [r?.firstname, r?.lastname].filter(Boolean).join(' ') || null;
  const byKey = new Map(updated.map((r) => [r.key, r]));
  return {
    selections: Object.keys(DEFAULTS).map((key) => ({
      key,
      label: KEY_LABELS[key],
      value: values[key],
      default: DEFAULTS[key],
      options: OPTIONS[key].map((option) => ({ value: option, label: LABELS[option] })),
      changedAt: byKey.get(key)?.updated_at ?? null,
      changedBy: name(byKey.get(key)),
    })),
    whop: await whopReadiness(),
    changes: changes.map((r) => ({ key: r.key, label: KEY_LABELS[r.key] || r.key, from: r.from_value, to: r.to_value, note: r.note, by: name(r), at: r.created_at })),
  };
}

/** Checks that Whop can take this role before it's switched on. Throws GatewaySelectionError. */
async function assertWhopCan(key) {
  const whopConfig = require('../modules/whop/config');
  if (!whopConfig.isConfigured('live')) {
    const missing = Object.values(whopConfig.describe('live'))
      .filter((item) => item && typeof item === 'object' && item.env && !item.configured && item.env !== whopConfig.VARS.live.webhookId)
      .map((item) => item.env);
    throw new GatewaySelectionError(409, `Whop isn’t fully set up on the server. Add ${missing.join(', ')} first.`);
  }
  const api = require('../modules/whop/api');
  try {
    await api.testConnection('live');
  } catch (error) {
    throw new GatewaySelectionError(409, `Whop didn’t accept the live keys: ${error.message}`);
  }
  if (key === 'withdrawal_ngn') {
    let methods;
    try {
      methods = await api.nigerianBankPayoutMethods('live');
    } catch (error) {
      throw new GatewaySelectionError(409, `Couldn’t ask Whop which payouts it supports: ${error.message}`);
    }
    if (!methods.length) {
      throw new GatewaySelectionError(409, 'Whop says it can’t pay out to Nigerian bank accounts in naira for this account. Withdrawals stay on Paystack.');
    }
  }
}

async function set({ key, value: next, note, actor }) {
  if (!ready) throw new GatewaySelectionError(503, 'Gateway settings are unavailable right now. Check the server logs.');
  if (!OPTIONS[key]) throw new GatewaySelectionError(404, 'Unknown setting.');
  if (!OPTIONS[key].includes(next)) throw new GatewaySelectionError(400, `Choose ${OPTIONS[key].map((o) => LABELS[o]).join(' or ')}.`);
  const reason = String(note || '').trim().slice(0, 500);
  if (key !== 'failover' && !reason) throw new GatewaySelectionError(400, 'Say why you’re switching (it’s kept for the record).');
  await load();
  const from = values[key];
  if (from === next) return getSettings();
  if (next === 'whop') await assertWhopCan(key);

  await sequelize.transaction(async (transaction) => {
    await sequelize.query(
      `INSERT INTO payment_gateway_selection (key, value, updated_by, updated_at) VALUES (:key, :value, :actor, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      { replacements: { key, value: next, actor: actor.id }, transaction }
    );
    await sequelize.query(
      'INSERT INTO payment_gateway_selection_changes (key, from_value, to_value, note, changed_by) VALUES (:key, :from, :to, :note, :actor)',
      { replacements: { key, from, to: next, note: reason || null, actor: actor.id }, transaction }
    );
  });
  values = { ...values, [key]: next };
  console.warn(`[Gateway selection] ${key}: ${from} → ${next} by user ${actor.id}`);
  return getSettings();
}

/** For tests: put the in-memory values back to the defaults, or set some. */
function resetForTests(next = {}) {
  values = { ...DEFAULTS, ...next };
}

module.exports = {
  DEFAULTS,
  OPTIONS,
  GatewaySelectionError,
  start,
  checkoutGateway,
  defaultGateway,
  withdrawalGateway,
  failoverEnabled,
  failoverGateway,
  withFailover,
  isOutage,
  getSettings,
  set,
  isReady: () => ready,
  resetForTests,
};
