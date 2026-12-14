const { holdProblems, feeProblems, unrefundedProblems, sharedFromSummary } = require('../../modules/liveQuiz/rules/moneyCheck');

const NOW = new Date('2026-12-13T12:00:00Z');
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60_000).toISOString();

const hold = (extra = {}) => ({
  status: 'held',
  amountMinor: 2_240_000,
  currency: 'NGN',
  episodeStatus: 'open',
  endedAt: null,
  holdLedgerMinor: 2_240_000,
  releaseLedgerMinor: 0,
  fromHoldMinor: 0,
  payoutsOff: 0,
  settlementStatus: null,
  ...extra,
});

describe('holds', () => {
  test('a hold for an open, live or just-ended quiz is fine', () => {
    expect(holdProblems(hold(), NOW)).toEqual([]);
    expect(holdProblems(hold({ episodeStatus: 'live' }), NOW)).toEqual([]);
    expect(holdProblems(hold({ episodeStatus: 'ended', endedAt: minutesAgo(20) }), NOW)).toEqual([]);
  });

  test('the wallet record must match the amount held', () => {
    expect(holdProblems(hold({ holdLedgerMinor: 2_000_000 }), NOW)).toEqual([
      'The wallet record for the hold (₦20,000.00) doesn’t match the amount held (₦22,400.00).',
    ]);
    expect(holdProblems(hold({ holdLedgerMinor: '0' }), NOW)).toHaveLength(1);
  });

  test('money still held for a quiz that no longer needs it', () => {
    expect(holdProblems(hold({ episodeStatus: 'cancelled' }), NOW)).toEqual(['₦22,400.00 is still held, but the quiz is cancelled.']);
    expect(holdProblems(hold({ episodeStatus: 'in_review' }), NOW)).toEqual(['₦22,400.00 is still held, but the quiz is in review.']);
    expect(holdProblems(hold({ episodeStatus: 'ended', endedAt: minutesAgo(61) }), NOW)).toEqual([
      '₦22,400.00 is still held more than an hour after the quiz ended.',
    ]);
  });

  test('given back: the release must match', () => {
    expect(holdProblems(hold({ status: 'released', episodeStatus: 'cancelled', releaseLedgerMinor: 2_240_000 }), NOW)).toEqual([]);
    expect(holdProblems(hold({ status: 'released', releaseLedgerMinor: 0 }), NOW)).toEqual([
      'The rewards given back (₦0.00) don’t match the amount held (₦22,400.00).',
    ]);
  });

  test('paid out: everything from the hold adds up, matches the wallets and is complete', () => {
    const paid = hold({ status: 'paid', episodeStatus: 'ended', endedAt: minutesAgo(600), fromHoldMinor: 2_240_000, settlementStatus: 'paid' });
    expect(holdProblems(paid, NOW)).toEqual([]);
    expect(holdProblems({ ...paid, fromHoldMinor: 2_100_000 }, NOW)).toEqual(['The payout used ₦21,000.00 of a ₦22,400.00 hold.']);
    expect(holdProblems({ ...paid, payoutsOff: 2 }, NOW)).toEqual(['2 payouts don’t match the wallet records.']);
    expect(holdProblems({ ...paid, payoutsOff: 1 }, NOW)).toEqual(['1 payout doesn’t match the wallet records.']);
    expect(holdProblems({ ...paid, settlementStatus: 'failed' }, NOW)).toEqual(['The hold is marked paid, but the payout isn’t complete.']);
  });

  test('dollars read as dollars', () => {
    expect(holdProblems(hold({ currency: 'USD', amountMinor: 1500, holdLedgerMinor: 1000 }), NOW)[0]).toContain('$10.00');
  });
});

describe('entry fees', () => {
  test('what was settled must equal what the payout shared', () => {
    expect(feeProblems({ currency: 'NGN', settledMinor: 16_800_000, sharedMinor: 16_800_000 })).toEqual([]);
    expect(feeProblems({ currency: 'NGN', settledMinor: 16_800_000, sharedMinor: 13_440_000 })).toEqual([
      'Entry fees settled (₦168,000.00) don’t match what the payout shared (₦134,400.00).',
    ]);
  });

  test('the summary is read in minor units, both shares together', () => {
    expect(sharedFromSummary({ entryFees: { NGN: { host: 134400, hallos: 33600, payments: 24 }, USD: { host: 8.01, hallos: 1.99, payments: 2 } } })).toEqual({
      NGN: 16_800_000,
      USD: 1000,
    });
    expect(sharedFromSummary(null)).toEqual({});
  });

  test('fees left unrefunded on a cancelled quiz', () => {
    expect(unrefundedProblems({ count: '0' })).toEqual([]);
    expect(unrefundedProblems({ count: '1' })).toEqual(['1 entry fee hasn’t been refunded since the quiz was cancelled.']);
    expect(unrefundedProblems({ count: 3 })).toEqual(['3 entry fees haven’t been refunded since the quiz was cancelled.']);
  });
});
