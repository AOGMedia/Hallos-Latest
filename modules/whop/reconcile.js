/**
 * The Whop safety net, every 5 minutes (one server at a time):
 *
 *  - Open Whop checkouts older than 10 minutes are checked with Whop and
 *    settled if paid (a webhook that never came, a buyer who closed the tab).
 *    Each is re-checked less often the longer it stays open; after 72 hours
 *    an unpaid checkout is closed as abandoned.
 *  - Withdrawals sent through Whop that are still processing are brought up to date.
 *  - The Whop webhook endpoint is checked (when WHOP_WEBHOOK_ID is set): staff
 *    are told if deliveries keep failing, before Whop disables it after 72 hours.
 *  - Once an hour, the balance naira withdrawals are paid from is compared with
 *    what creators are owed; staff are told when it can't cover it.
 *
 * Nothing here runs in tests unless asked (runOnce), and every step is
 * independent: one failing never stops the others.
 */
const sequelize = require('../../config/db');
const attempts = require('../../services/paymentAttemptService');
const config = require('./config');

const LOCK_KEY = 'hallos:whop:reconcile';
let lastRun = null;
let lastBalanceCheck = 0;
const snapshot = { webhook: { live: null, test: null }, balance: null };

function alert(key, title, lines) {
  try {
    require('../../services/staffAlertService').notify(key, { title, lines });
  } catch {
    // never breaks the job
  }
}

async function settleOpenCheckouts() {
  const open = await attempts.staleWhop({ olderThanMinutes: 10, newerThanHours: 72, limit: 50 });
  const checkout = require('./checkout');
  let settled = 0;
  for (const attempt of open) {
    try {
      const outcome = await checkout.confirm(attempt.reference, { via: 'reconcile' });
      if (outcome.status === 'succeeded' && !outcome.already) settled += 1;
    } catch (error) {
      console.error(`[Whop reconcile] ${attempt.reference}:`, error.message);
    }
  }
  const abandoned = await attempts.abandonExpiredWhop({ hours: 72 });
  return { checked: open.length, settled, abandoned };
}

async function syncPayouts() {
  const [rows] = await sequelize.query(
    `SELECT transfer_reference FROM payouts
      WHERE payment_gateway = 'whop' AND status = 'processing' AND transfer_reference IS NOT NULL
        AND updated_at < NOW() - INTERVAL '10 minutes' AND created_at > NOW() - INTERVAL '30 days'
      ORDER BY updated_at ASC LIMIT 25`
  );
  const payouts = require('./payouts');
  let changed = 0;
  for (const row of rows) {
    try {
      const outcome = await payouts.syncFromWhop(row.transfer_reference, 'live');
      if (outcome === 'payout_completed' || outcome === 'payout_failed') changed += 1;
    } catch (error) {
      console.error(`[Whop reconcile] payout ${row.transfer_reference}:`, error.message);
    }
  }
  return { checked: rows.length, changed };
}

async function checkWebhooks() {
  const api = require('./api');
  for (const mode of ['live', 'test']) {
    const id = config.webhookId(mode);
    if (!id || !config.apiKey(mode)) continue;
    try {
      const hook = await api.retrieveWebhook(id, mode);
      snapshot.webhook[mode] = { ...hook, checkedAt: new Date().toISOString() };
      if (mode === 'live' && (hook.disabledAt || !hook.enabled || hook.consecutiveFailures >= 5)) {
        alert('payments.problem', hook.disabledAt ? 'Whop disabled the Hallos webhook' : 'Whop webhooks to Hallos keep failing', [
          `Endpoint: ${hook.url}`,
          `Failures in a row: ${hook.consecutiveFailures}`,
          hook.failingSince ? `Failing since: ${new Date(hook.failingSince).toUTCString()}` : null,
          hook.disabledAt ? `Disabled: ${hook.disabledReason || 'delivery failures'}. Re-enable it in the Whop dashboard; payments are being settled by the 5-minute check meanwhile.` : 'Whop disables it after 72 hours of failures. Payments are still settled by the 5-minute check.',
        ].filter(Boolean));
      }
    } catch (error) {
      snapshot.webhook[mode] = { error: error.message, checkedAt: new Date().toISOString() };
    }
  }
}

/** What creators are owed in naira (minor units): wallet balances plus withdrawals not yet paid out. */
async function nairaLiabilities() {
  const [[wallets]] = await sequelize.query(
    `SELECT COALESCE(SUM(balance_available), 0)::bigint AS available, COALESCE(SUM(balance_pending), 0)::bigint AS pending
       FROM wallet_accounts WHERE currency = 'NGN'`
  );
  const [[queued]] = await sequelize.query(
    `SELECT COALESCE(SUM(net_amount), 0)::numeric AS amount FROM payouts WHERE currency = 'NGN' AND status IN ('pending', 'processing')`
  );
  return {
    walletsMinor: Number(wallets.available) + Number(wallets.pending),
    queuedWithdrawalsMinor: Math.round(Number(queued.amount) * 100),
  };
}

async function paystackBalanceMinor() {
  const { paystackClient } = require('../../config/paystack');
  const { data } = await paystackClient.get('/balance', { timeout: 15000 });
  const ngn = (Array.isArray(data?.data) ? data.data : []).find((b) => String(b.currency).toUpperCase() === 'NGN');
  return ngn ? Number(ngn.balance) : null;
}

/**
 * Can the balance naira withdrawals come from cover what creators are owed?
 * Paystack's balance is read from Paystack; Whop doesn't offer a per-currency
 * balance API, so for Whop only the amount owed is shown (check the Whop dashboard).
 */
async function checkBalance({ force = false } = {}) {
  if (!force && Date.now() - lastBalanceCheck < 60 * 60 * 1000) return snapshot.balance;
  lastBalanceCheck = Date.now();
  const source = require('../../services/gatewaySelectionService').withdrawalGateway('NGN');
  const owed = await nairaLiabilities();
  let balanceMinor = null;
  let error = null;
  if (source === 'paystack') {
    try {
      balanceMinor = await paystackBalanceMinor();
    } catch (e) {
      error = `Couldn’t read the Paystack balance: ${e.response?.data?.message || e.message}`;
    }
  }
  const owedMinor = owed.walletsMinor + owed.queuedWithdrawalsMinor;
  const short = balanceMinor != null && balanceMinor < owedMinor;
  snapshot.balance = {
    source,
    currency: 'NGN',
    balance: balanceMinor == null ? null : balanceMinor / 100,
    owed: owedMinor / 100,
    wallets: owed.walletsMinor / 100,
    queuedWithdrawals: owed.queuedWithdrawalsMinor / 100,
    shortfall: short ? (owedMinor - balanceMinor) / 100 : 0,
    short,
    readable: balanceMinor != null,
    error,
    checkedAt: new Date().toISOString(),
  };
  if (short) {
    alert('payments.balance_low', `The ${source === 'paystack' ? 'Paystack' : 'Whop'} balance can’t cover what creators are owed`, [
      `Balance: NGN ${(balanceMinor / 100).toLocaleString('en-US')}`,
      `Owed to creators: NGN ${(owedMinor / 100).toLocaleString('en-US')} (wallets ${(owed.walletsMinor / 100).toLocaleString('en-US')}, withdrawals in progress ${(owed.queuedWithdrawalsMinor / 100).toLocaleString('en-US')})`,
      `Short by: NGN ${((owedMinor - balanceMinor) / 100).toLocaleString('en-US')}`,
      'Top up the balance so withdrawals don’t fail.',
    ]);
  }
  return snapshot.balance;
}

async function runSteps() {
  const result = { at: new Date().toISOString() };
  const step = async (name, fn) => {
    try {
      result[name] = await fn();
    } catch (error) {
      result[name] = { error: error.message };
      console.error(`[Whop reconcile] ${name} failed:`, error.message);
    }
  };
  if (attempts.isReady()) await step('checkouts', settleOpenCheckouts);
  if (config.canCharge('live')) {
    await step('payouts', syncPayouts);
    await step('webhooks', checkWebhooks);
  }
  await step('balance', () => checkBalance());
  lastRun = result;
  return result;
}

/** One pass, unless another server is already running one. */
async function runOnce() {
  return sequelize.transaction(async (transaction) => {
    const [[row]] = await sequelize.query('SELECT pg_try_advisory_xact_lock(hashtext(:key)) AS got', { replacements: { key: LOCK_KEY }, transaction });
    if (!row?.got) return { skipped: 'another server is running this' };
    return runSteps();
  });
}

function start() {
  if (process.env.NODE_ENV === 'test') return;
  const cron = require('node-cron');
  cron.schedule('*/5 * * * *', () => {
    runOnce().catch((error) => console.error('[Whop reconcile] Run failed:', error.message));
  });
  console.log('⏰ Whop reconciler scheduled every 5 minutes');
}

const status = () => ({ lastRun, webhook: snapshot.webhook, balance: snapshot.balance });

module.exports = { start, runOnce, status, checkBalance, nairaLiabilities };
