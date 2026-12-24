'use strict';
/**
 * Quiz notifications (modules/quizNotify) without a database: settings fall
 * back to the defaults, only known true/false values are saved, AI players
 * get nothing, a kind that's switched off is neither saved nor pushed, and a
 * failure never escapes to the game code that called it.
 */

const mockQuery = jest.fn();
jest.mock('../config/db', () => ({ query: (...args) => mockQuery(...args) }));
jest.mock('../middleware/authMiddleware', () => (req, res, next) => next());

const mockAdd = jest.fn();
jest.mock('../modules/inbox', () => ({ add: (...args) => mockAdd(...args) }));

const mockEmit = jest.fn();
const mockWs = {
  io: { to: jest.fn(() => ({ emit: mockEmit })) },
  userRoom: (id) => `user:${id}`,
  serverPlayers: new Map([[900, () => {}]]),
};
jest.mock('../services/websocketManager', () => mockWs);

const mockSendMail = jest.fn();
jest.mock('../services/mailTransport', () => ({ sendMail: (...args) => mockSendMail(...args) }));

const quizNotify = require('../modules/quizNotify');

/** Lets the setImmediate inside notify, and the awaits after it, finish. */
const settle = () => new Promise((r) => setTimeout(r, 20));

/** Answers SQL by what it asks for: saved settings, the person, or nothing. */
function database({ prefs = null, email = 'p@example.com' } = {}) {
  mockQuery.mockImplementation(async (sql) => {
    if (/FROM quiz_notification_prefs/.test(sql)) return prefs ? [{ prefs }] : [];
    if (/FROM "Users"/.test(sql)) return [{ firstname: 'Bola', email }];
    if (/FROM user_quiz_stats/.test(sql)) return [{ nickname: 'Tunde' }];
    return [];
  });
}

beforeAll(async () => {
  database();
  await quizNotify.ensure();
});

beforeEach(() => {
  jest.clearAllMocks();
  database();
  mockAdd.mockResolvedValue({ id: 1, kind: 'quiz.match_won', title: 't', body: '', url: '/wallet', read: false });
});

describe('settings', () => {
  test('someone who never chose gets the defaults', async () => {
    const prefs = await quizNotify.prefsOf(5);
    expect(prefs).toEqual(quizNotify.GROUPS);
    expect(prefs).not.toBe(quizNotify.GROUPS);
  });

  test('saved choices win, unknown or non true/false values are ignored', async () => {
    database({ prefs: { money: { email: false }, challenges: { app: 'yes' }, extra: { app: true } } });
    const prefs = await quizNotify.prefsOf(5);
    expect(prefs.money).toEqual({ app: true, email: false });
    expect(prefs.challenges).toEqual({ app: true, email: false });
    expect(prefs.extra).toBeUndefined();
  });

  test('saving keeps only known groups and true/false values', async () => {
    const saved = await quizNotify.savePrefs(5, { events: { app: false }, money: { email: 'no' }, hack: { app: true } });
    expect(saved.events.app).toBe(false);
    expect(saved.money.email).toBe(true);
    expect(saved.hack).toBeUndefined();
    const insert = mockQuery.mock.calls.find(([sql]) => /INSERT INTO quiz_notification_prefs/.test(sql));
    expect(JSON.parse(insert[1].replacements.prefs).events.app).toBe(false);
  });
});

describe('notify', () => {
  test('saves it as a quiz item and pushes it live to every tab of the person', async () => {
    quizNotify.notify(7, 'match_won', { title: 'You beat Tunde', body: 'b', url: '/wallet', action: 'Open wallet' });
    await settle();
    expect(mockAdd).toHaveBeenCalledWith(7, expect.objectContaining({ kind: 'quiz.match_won', title: 'You beat Tunde', url: '/wallet' }));
    expect(mockWs.io.to).toHaveBeenCalledWith('user:7');
    expect(mockEmit).toHaveBeenCalledWith('quiz_notification', expect.objectContaining({ id: 1, action: 'Open wallet' }));
    expect(mockSendMail).toHaveBeenCalledTimes(1); // money emails are on by default
  });

  test('AI players get nothing', async () => {
    quizNotify.notify(900, 'match_won', { title: 'x' });
    await settle();
    expect(mockAdd).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test('a group switched off is neither saved nor pushed nor emailed', async () => {
    database({ prefs: { money: { app: false, email: false } } });
    quizNotify.notify(7, 'match_won', { title: 'x' });
    await settle();
    expect(mockAdd).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  test('kinds that are not worth an email never send one', async () => {
    database({ prefs: { challenges: { email: true } } });
    quizNotify.notify(7, 'challenge_declined', { title: 'x' });
    await settle();
    expect(mockAdd).toHaveBeenCalled();
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  test('unknown kinds and missing titles do nothing', async () => {
    quizNotify.notify(7, 'nope', { title: 'x' });
    quizNotify.notify(7, 'match_won', {});
    await settle();
    expect(mockAdd).not.toHaveBeenCalled();
  });

  test('a failing save or email never escapes', async () => {
    mockAdd.mockRejectedValue(new Error('db down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => quizNotify.notify(7, 'match_won', { title: 'x' })).not.toThrow();
    await settle();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('the worded events', () => {
  test('a missed challenge names the challenger and the stake', async () => {
    quizNotify.safely('challengeMissed', { opponentId: 7, challengerId: 8, wager: 250 });
    await settle();
    expect(mockAdd).toHaveBeenCalledWith(7, expect.objectContaining({
      kind: 'quiz.challenge_missed',
      title: 'You missed a challenge from Tunde',
      body: '250 MP each. It ran out before you answered.',
    }));
  });

  test('tournament prizes say the place in words people use', async () => {
    quizNotify.safely('tournamentPrize', { userId: 7, name: 'Friday cup', placement: 2, amount: 1200 });
    await settle();
    expect(mockAdd).toHaveBeenCalledWith(7, expect.objectContaining({ title: 'You came 2nd in Friday cup, +1,200 MP' }));
  });

  test('an unknown event never throws', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => quizNotify.safely('nope', {})).not.toThrow();
    spy.mockRestore();
  });
});
