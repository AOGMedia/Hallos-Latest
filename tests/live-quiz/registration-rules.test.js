const { cleanRegisterInput, feeFor, registrationBlock, cardProblem, gatewayFor } = require('../../modules/liveQuiz/rules/registration');

const now = new Date('2026-12-10T12:00:00Z');
const episode = (patch = {}) => ({
  status: 'open',
  startsAt: '2026-12-12T18:00:00Z',
  maxContestants: 10,
  kind: 'standard',
  hostId: 1,
  ...patch,
});
const block = (patch = {}) => registrationBlock({ episode: episode(), userId: 2, confirmed: 0, team: null, teamConfirmed: 0, now, ...patch });

describe('cleanRegisterInput', () => {
  test('a free quiz is always free, whatever was asked', () => {
    expect(cleanRegisterInput({ method: 'card', currency: 'USD' }, { pricePoints: 0 })).toEqual({ method: 'free', currency: null, teamId: null, teamToken: null });
  });

  test('a paid quiz needs wallet or card and a currency', () => {
    expect(() => cleanRegisterInput({}, { pricePoints: 2 })).toThrow('Choose how to pay');
    expect(() => cleanRegisterInput({ method: 'free' }, { pricePoints: 2 })).toThrow('Choose how to pay');
    expect(() => cleanRegisterInput({ method: 'wallet', currency: 'EUR' }, { pricePoints: 2 })).toThrow('Choose naira or dollars');
    expect(cleanRegisterInput({ method: 'wallet', currency: 'NGN', teamId: 't1' }, { pricePoints: '2.50' })).toEqual({
      method: 'wallet',
      currency: 'NGN',
      teamId: 't1',
      teamToken: null,
    });
  });

  test('keeps a team link token, cut to a sane length', () => {
    expect(cleanRegisterInput({ teamToken: 'x'.repeat(100) }, { pricePoints: 0 }).teamToken).toHaveLength(64);
  });
});

describe('feeFor', () => {
  test('points times the point value, in minor units, without float drift', () => {
    expect(feeFor(5, 140000)).toBe(700000); // 5 MP at ₦1,400 = ₦7,000
    expect(feeFor('0.10', 100)).toBe(10); // 0.1 MP at $1 = 10 cents
    expect(feeFor(2.35, 140000)).toBe(329000);
  });
});

describe('registrationBlock', () => {
  test('an open quiz with room says yes', () => {
    expect(block()).toBeNull();
  });

  test('only open quizzes take registrations', () => {
    expect(block({ episode: episode({ status: 'live' }) })).toBe('This quiz has already started.');
    expect(block({ episode: episode({ status: 'ended' }) })).toBe('This quiz has ended.');
    expect(block({ episode: episode({ status: 'cancelled' }) })).toBe('This quiz was cancelled.');
    expect(block({ episode: episode({ status: 'awaiting_funds' }) })).toBe('This quiz isn’t open for registration.');
  });

  test('closes at the start time', () => {
    expect(block({ episode: episode({ startsAt: '2026-12-10T12:00:00Z' }) })).toBe('This quiz has already started.');
    expect(block({ episode: episode({ startsAt: null }) })).toBe('This quiz has already started.');
  });

  test('the host can’t register for their own quiz', () => {
    expect(block({ userId: 1 })).toMatch(/You’re the host/);
  });

  test('full at the contestant limit', () => {
    expect(block({ confirmed: 9 })).toBeNull();
    expect(block({ confirmed: 10 })).toBe('This quiz is full.');
  });

  test('competitions need a team with room', () => {
    const competition = episode({ kind: 'competition' });
    expect(block({ episode: competition })).toBe('Choose a team to join.');
    expect(block({ episode: competition, team: { id: 't', cap: null }, teamConfirmed: 99 })).toBeNull();
    expect(block({ episode: competition, team: { id: 't', cap: 3 }, teamConfirmed: 2 })).toBeNull();
    expect(block({ episode: competition, team: { id: 't', cap: 3 }, teamConfirmed: 3 })).toMatch(/team is full/);
  });
});

describe('card payments', () => {
  test('Stripe’s $0.50 minimum', () => {
    expect(cardProblem({ currency: 'USD', amountMinor: 49 })).toMatch(/\$0.50/);
    expect(cardProblem({ currency: 'USD', amountMinor: 50 })).toBeNull();
    expect(cardProblem({ currency: 'NGN', amountMinor: 10 })).toBeNull();
  });

  test('naira through Paystack, dollars through Stripe', () => {
    expect(gatewayFor('NGN')).toBe('paystack');
    expect(gatewayFor('USD')).toBe('stripe');
  });
});
