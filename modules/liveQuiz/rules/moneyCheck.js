/**
 * The daily money check, as pure rules: given what the database says about one
 * quiz's money, list anything that doesn't add up. Amounts are minor units.
 *
 * What must be true:
 *   - every hold has a wallet record for exactly the amount held
 *   - a hold given back has a wallet record for exactly that amount
 *   - a hold paid out: prizes (before the fee) plus what went back equal the hold,
 *     every payout has a wallet record for its amount, and the payout is complete
 *   - a hold still held belongs to a quiz that can still use it (not one that was
 *     cancelled or sent back, and not one that ended over an hour ago)
 *   - the entry fees a payout settled equal what it shared out
 *   - a cancelled quiz has no entry fee still waiting to be refunded after an hour
 */

const STALE_MINUTES = 60;
/** A hold is only expected while the quiz is approved, live or just ended. */
const HOLDS_ALLOWED = ['awaiting_funds', 'open', 'live', 'ended'];

const money = (minor, currency) => {
  const amount = (Number(minor) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${currency === 'USD' ? '$' : '₦'}${amount}`;
};
const minutesSince = (date, now) => (date ? (now.getTime() - new Date(date).getTime()) / 60_000 : 0);

/**
 * @param {object} h one hold: { status, amountMinor, currency, episodeStatus, endedAt,
 *   holdLedgerMinor, releaseLedgerMinor, fromHoldMinor, payoutsOff, settlementStatus }
 * @returns {string[]} plain-language problems (empty when it all adds up)
 */
function holdProblems(h, now = new Date()) {
  const problems = [];
  const m = (minor) => money(minor, h.currency);
  const held = Number(h.amountMinor);

  if (Number(h.holdLedgerMinor) !== held) {
    problems.push(`The wallet record for the hold (${m(h.holdLedgerMinor)}) doesn’t match the amount held (${m(held)}).`);
  }
  if (h.status === 'released' && Number(h.releaseLedgerMinor) !== held) {
    problems.push(`The rewards given back (${m(h.releaseLedgerMinor)}) don’t match the amount held (${m(held)}).`);
  }
  if (h.status === 'paid') {
    if (Number(h.fromHoldMinor) !== held) problems.push(`The payout used ${m(h.fromHoldMinor)} of a ${m(held)} hold.`);
    if (Number(h.payoutsOff) > 0) {
      problems.push(`${h.payoutsOff} ${Number(h.payoutsOff) === 1 ? 'payout doesn’t' : 'payouts don’t'} match the wallet records.`);
    }
    if (h.settlementStatus !== 'paid') problems.push('The hold is marked paid, but the payout isn’t complete.');
  }
  if (h.status === 'held') {
    if (!HOLDS_ALLOWED.includes(h.episodeStatus)) {
      problems.push(`${m(held)} is still held, but the quiz is ${String(h.episodeStatus).replace(/_/g, ' ')}.`);
    } else if (h.episodeStatus === 'ended' && minutesSince(h.endedAt, now) > STALE_MINUTES) {
      problems.push(`${m(held)} is still held more than an hour after the quiz ended.`);
    }
  }
  return problems;
}

/**
 * @param {object} f one settled quiz's entry fees in one currency:
 *   { currency, settledMinor, sharedMinor }
 */
function feeProblems(f) {
  if (Number(f.settledMinor) === Number(f.sharedMinor)) return [];
  return [`Entry fees settled (${money(f.settledMinor, f.currency)}) don’t match what the payout shared (${money(f.sharedMinor, f.currency)}).`];
}

/** @param {object} c a cancelled quiz: { count } entry fees still marked paid */
function unrefundedProblems(c) {
  const n = Number(c.count);
  if (!(n > 0)) return [];
  return [`${n} ${n === 1 ? 'entry fee hasn’t' : 'entry fees haven’t'} been refunded since the quiz was cancelled.`];
}

/** The minor units a settlement's summary says it shared out, per currency. */
function sharedFromSummary(summary) {
  const out = {};
  for (const [currency, f] of Object.entries(summary?.entryFees ?? {})) {
    out[currency] = Math.round((Number(f.host) + Number(f.hallos)) * 100);
  }
  return out;
}

module.exports = { holdProblems, feeProblems, unrefundedProblems, sharedFromSummary, STALE_MINUTES, HOLDS_ALLOWED };
