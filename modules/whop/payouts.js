/**
 * Creator withdrawals paid out through Whop (when a super admin switches naira
 * withdrawals to Whop; see services/gatewaySelectionService.js).
 *
 * The money leaves Hallos's Whop balance, so it must hold enough naira; the
 * balance monitor (reconcile.js) warns staff before it runs short.
 *
 * Steps, each with its own idempotency key so a retry never pays twice:
 *   1. Pick Whop's Nigerian bank payout method (the creator's bank if Whop lists it).
 *   2. Ask Whop which fields that method needs and fill them from the withdrawal.
 *      For Nigerian bank deposits Whop asks for the account number and the CBN
 *      bank code (checked against the live account, Dec 2026). If Whop needs
 *      something Hallos doesn't collect, stop with a clear message.
 *   3. Save the bank account as a third-party recipient.
 *   4. Get a quote for exactly the creator's net amount, then create the payout.
 * Whop's payout.* webhooks (and the reconciler) finish the withdrawal: completed
 * moves the money out of the creator's pending balance; failed returns it.
 *
 * Withdrawals always use live keys: there are no sandbox payouts on Whop.
 */
const api = require('./api');

const MODE = 'live';
const norm = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/\b(bank|plc|limited|ltd|nigeria|of|the|microfinance|mfb)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

class WhopPayoutError extends Error {
  constructor(message, definite = true) {
    super(message);
    this.name = 'WhopPayoutError';
    this.definite = definite;
  }
}

function pickMethod(methods, bankName) {
  const target = norm(bankName);
  if (target) {
    const exact = methods.find((m) => norm(m.name) === target);
    if (exact) return exact;
    const close = methods.find((m) => m.name && (norm(m.name).includes(target) || target.includes(norm(m.name))) && norm(m.name).length > 2);
    if (close) return close;
  }
  return methods.find((m) => !m.parentId) || methods[0] || null;
}

function optionValue(field, wanted) {
  const options = Array.isArray(field.options) ? field.options : [];
  const target = norm(wanted);
  const label = (o) => (typeof o === 'object' ? o.label || o.name || o.value : o);
  const value = (o) => (typeof o === 'object' ? o.value ?? o.id ?? o.label : o);
  const match = options.find((o) => norm(label(o)) === target) || options.find((o) => target && norm(label(o)).includes(target));
  return match ? String(value(match)) : null;
}

/** Fills Whop's required fields for this withdrawal, or throws naming what's missing. */
function fillFields(required, payout, { bankCode = null } = {}) {
  const fields = {};
  for (const field of required) {
    const key = `${field.id || ''} ${field.type || ''} ${field.label || ''}`.toLowerCase();
    let value = null;
    if (/account_number|account number|nuban/.test(key)) value = payout.accountNumber;
    else if (/routing|bank_code|bank code|cbn|sort_code|sort code/.test(key)) value = bankCode;
    else if (/bill_reference|reference_number|message/.test(key)) value = 'Hallos withdrawal';
    else if (/account_name|account name|holder/.test(key)) value = payout.accountName;
    else if (/account_type|account type/.test(key)) value = optionValue(field, 'savings') || optionValue(field, 'checking') || 'Savings';
    else if (/bank/.test(key) && field.input_type === 'options') value = optionValue(field, payout.bankName);
    if (value) fields[field.id] = String(value);
    else if (field.required) {
      throw new WhopPayoutError(`Whop needs “${field.label || field.id}” for Nigerian bank payouts, which Hallos doesn’t collect. Switch naira withdrawals back to Paystack in the admin.`);
    }
  }
  return fields;
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first: parts[0] || 'Hallos', last: parts[0] || 'Creator' };
  return { first: parts.slice(0, -1).join(' ').slice(0, 100), last: parts[parts.length - 1].slice(0, 100) };
}

/** The bank's code: as the creator chose it, else looked up from the bank name we stored. */
async function resolveBankCode(payout, given) {
  if (given) return String(given).trim();
  const stored = String(payout.bankName || '').match(/^Bank Code:\s*(\S+)/);
  if (stored) return stored[1];
  try {
    return await require('../../services/payoutService').getBankCode(payout.bankName);
  } catch {
    return null;
  }
}

/**
 * Sends a pending withdrawal through Whop. Returns { success, payout, whopPayout }.
 * Throws on failure (funds are released by the caller).
 * `bankCode`: the bank code the creator picked (it isn't stored on the payout).
 */
async function process(payoutId, { bankCode = null } = {}) {
  const Payout = require('../../models/Payout');
  const User = require('../../models/User');
  const payout = await Payout.findByPk(payoutId);
  if (!payout) throw new Error('Payout not found');
  if (payout.status !== 'pending') throw new Error('Payout already processed');
  if (String(payout.currency).toUpperCase() !== 'NGN') throw new WhopPayoutError('Whop withdrawals are set up for naira only.');

  try {
    const methods = await api.nigerianBankPayoutMethods(MODE);
    const method = pickMethod(methods, payout.bankName);
    if (!method) throw new WhopPayoutError('Whop can’t pay out to Nigerian bank accounts for this account.');
    const required = await api.payoutRequiredFields(MODE, method.id);
    const fields = fillFields(required, payout, { bankCode: await resolveBankCode(payout, bankCode) });
    const user = await User.findByPk(payout.userId, { attributes: ['email'] });
    const name = splitName(payout.accountName);
    const saved = await api.createPayoutMethod({
      mode: MODE,
      idempotencyKey: `hallos-payout-method-${payout.id}`,
      supportedMethodId: method.id,
      fields,
      recipient: { first_name: name.first, last_name: name.last, country: 'NG', email: String(user?.email || 'payouts@hallos.net').slice(0, 50) },
      nickname: `hallos-${payout.id}`.slice(0, 60),
    });
    const quote = await api.createPayoutQuote({
      mode: MODE,
      idempotencyKey: `hallos-payout-quote-${payout.id}`,
      payoutMethodId: saved.id,
      recipientMinor: Math.round(Number(payout.netAmount) * 100),
      currency: 'NGN',
    });
    const whopPayout = await api.createPayout({
      mode: MODE,
      idempotencyKey: `hallos-payout-${payout.id}`,
      payoutMethodId: saved.id,
      quote,
      currency: 'NGN',
      metadata: { payoutId: String(payout.id), userId: String(payout.userId) },
    });
    if (['failed', 'denied', 'canceled', 'reversed'].includes(whopPayout.status)) {
      throw new WhopPayoutError(whopPayout.failure?.message || `Whop ${whopPayout.status} the payout.`);
    }
    payout.transferReference = whopPayout.id;
    payout.status = 'processing';
    await payout.save();
    return { success: true, payout, whopPayout };
  } catch (error) {
    const reason = error.message || 'Whop payout failed';
    const fresh = await Payout.findByPk(payoutId);
    if (fresh && fresh.status === 'pending') {
      fresh.status = 'failed';
      fresh.failureReason = String(reason).slice(0, 500);
      await fresh.save();
    }
    throw new Error(reason);
  }
}

/**
 * Brings a Whop withdrawal up to date (from a payout.* webhook or the reconciler).
 * Re-reads the payout from Whop; never trusts the event body.
 */
async function syncFromWhop(whopPayoutId, mode = MODE) {
  const Payout = require('../../models/Payout');
  const payout = await Payout.findOne({ where: { transferReference: whopPayoutId, paymentGateway: 'whop' } });
  if (!payout) return 'ignored_not_ours';
  if (['completed', 'failed'].includes(payout.status)) return `payout_already_${payout.status}`;
  const current = await api.retrievePayout(whopPayoutId, mode);
  const wallet = require('../../services/walletService');
  const User = require('../../models/User');
  const email = require('../../utils/email');

  if (current.status === 'completed') {
    payout.status = 'completed';
    await payout.save();
    await wallet.completeWithdrawal(payout.userId, payout.amount, payout.currency);
    try {
      const Transaction = require('../../models/Transaction');
      await Transaction.create({
        userId: payout.userId,
        transactionType: 'payout',
        amount: payout.netAmount,
        currency: payout.currency,
        referenceType: 'payout',
        referenceId: payout.id,
        description: 'Withdrawal via Whop',
        metadata: { whopPayoutId, gateway: 'whop' },
      });
      const user = await User.findByPk(payout.userId);
      if (user) await email.sendWithdrawalConfirmationEmail(user.email, user.firstname, payout.amount, payout.netAmount, payout.bankName, payout.accountNumber);
    } catch (error) {
      console.error('[Whop payouts] After-completion steps failed:', error.message);
    }
    return 'payout_completed';
  }

  if (['failed', 'denied', 'canceled', 'reversed'].includes(current.status)) {
    payout.status = 'failed';
    payout.failureReason = String(current.failure?.message || `Whop ${current.status} the payout`).slice(0, 500);
    await payout.save();
    await wallet.releaseLockedAmount(payout.userId, payout.amount, payout.currency);
    try {
      const user = await User.findByPk(payout.userId);
      if (user) await email.sendWithdrawalFailureEmail(user.email, user.firstname, payout.amount, payout.failureReason);
    } catch (error) {
      console.error('[Whop payouts] Failure email failed:', error.message);
    }
    require('../../services/staffAlertService').notify('payouts.failed', {
      title: 'A naira withdrawal through Whop failed',
      lines: [`Creator: #${payout.userId}`, `Amount: NGN ${Number(payout.amount).toLocaleString('en-US')}`, `Reason: ${payout.failureReason}`, 'The money was returned to their wallet.'],
    });
    return 'payout_failed';
  }
  return `payout_${current.status || 'pending'}`;
}

module.exports = { process, syncFromWhop, fillFields, pickMethod, splitName, resolveBankCode, WhopPayoutError };
