/**
 * Whop keys and addresses, per mode. Live is Whop production; test is the Whop
 * sandbox (sandbox.whop.com), a separate environment with its own account, keys
 * and webhooks. The two key formats look the same, so they are never mixed:
 * each mode only ever reads its own variables.
 */
const LIVE_API = 'https://api.whop.com/api/v1';
const SANDBOX_API = 'https://sandbox-api.whop.com/api/v1';

// The placeholders from .env.example ("your_…") count as not set, so a copied
// example file can never make Whop look configured.
const env = (name) => {
  const value = String(process.env[name] || '').trim();
  return value.startsWith('your_') ? '' : value;
};

const VARS = {
  live: { key: 'WHOP_API_KEY', account: 'WHOP_ACCOUNT_ID', webhook: 'WHOP_WEBHOOK_SECRET', webhookId: 'WHOP_WEBHOOK_ID' },
  test: { key: 'WHOP_SANDBOX_API_KEY', account: 'WHOP_SANDBOX_ACCOUNT_ID', webhook: 'WHOP_SANDBOX_WEBHOOK_SECRET', webhookId: 'WHOP_SANDBOX_WEBHOOK_ID' },
};

const modeOf = (mode) => (mode === 'test' ? 'test' : 'live');

/** The integration tests point both modes at a local fake. Only honoured when NODE_ENV is "test". */
function apiBase(mode) {
  const forTests = process.env.NODE_ENV === 'test' ? env('WHOP_API_BASE_FOR_TESTS') : '';
  if (forTests) return forTests.replace(/\/+$/, '');
  return modeOf(mode) === 'test' ? SANDBOX_API : LIVE_API;
}

const apiKey = (mode) => env(VARS[modeOf(mode)].key);
const accountId = (mode) => env(VARS[modeOf(mode)].account);
const webhookSecret = (mode) => env(VARS[modeOf(mode)].webhook);
const webhookId = (mode) => env(VARS[modeOf(mode)].webhookId);
const apiVersionDate = () => env('WHOP_API_VERSION_DATE');
/** current: account_id + variant (Whop's current API). legacy: company_id + plan. */
const checkoutShape = () => (env('WHOP_CHECKOUT_SHAPE') === 'legacy' ? 'legacy' : 'current');

/** Ready to take payments in this mode: a key and the account to charge for. */
const canCharge = (mode) => Boolean(apiKey(mode) && accountId(mode));
/** Fully set up: can charge and can verify webhooks. */
const isConfigured = (mode) => canCharge(mode) && Boolean(webhookSecret(mode));

const hint = (value) => (value ? `${value.slice(0, 6)}…${value.slice(-4)}` : null);

function describe(mode) {
  const m = modeOf(mode);
  return {
    mode: m,
    apiKey: { configured: Boolean(apiKey(m)), hint: hint(apiKey(m)), env: VARS[m].key },
    accountId: { configured: Boolean(accountId(m)), value: accountId(m) || null, env: VARS[m].account },
    webhookSecret: { configured: Boolean(webhookSecret(m)), looksRight: /^(ws|whsec)_/.test(webhookSecret(m)), env: VARS[m].webhook },
    webhookId: { configured: Boolean(webhookId(m)), env: VARS[m].webhookId },
    canCharge: canCharge(m),
    configured: isConfigured(m),
  };
}

module.exports = {
  LIVE_API,
  SANDBOX_API,
  VARS,
  apiBase,
  apiKey,
  accountId,
  webhookSecret,
  webhookId,
  apiVersionDate,
  checkoutShape,
  canCharge,
  isConfigured,
  describe,
  modeOf,
};
