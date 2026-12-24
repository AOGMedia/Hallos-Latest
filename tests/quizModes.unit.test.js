'use strict';
/**
 * Stage 4b: ways to play against AI players (game rules in quizBots/modes.js,
 * progress in quizClimb/play.js) and quick reactions. The key promise: a game
 * between people never carries a mode, so none of this can change it.
 */
jest.mock('../config/db', () => ({ query: jest.fn(async () => []), transaction: async (fn) => fn({}), random: () => 'random' }));
jest.mock('../middleware/authMiddleware', () => (req, res, next) => next());
jest.mock('../models/QuizMatch', () => ({ findByPk: jest.fn() }));

const modes = require('../modules/quizBots/modes');
const model = require('../modules/quizClimb/model');
const c = require('../modules/quizClimb/collection');
const p = require('../modules/quizClimb/play');

const XP_AT = (level) => (level - 1) * model.LEVEL_XP;
const NOW = Date.parse('2026-12-23T11:00:00Z'); // a Wednesday, Chidi's boss week
const match = (mode, scores = [0, 0]) => ({
  participants: [
    { userId: 1, score: scores[0] },
    { userId: 99, score: scores[1], isBot: true, turns: true, ...(mode ? { mode } : {}) },
  ],
});

describe('the game rules of each way to play', () => {
  test('a game between people never has a mode', () => {
    expect(modes.modeOf({ participants: [{ userId: 1, mode: 'speed' }, { userId: 2, mode: 'speed' }] })).toBeNull();
    expect(modes.modeOf(match(null))).toBeNull();
    expect(modes.modeOf(match('made-up'))).toBeNull();
    expect(modes.modeOf(match('speed'))).toBe('speed');
  });
  test('speed round: answering in 3 seconds doubles the speed points; other modes keep normal points', () => {
    expect(modes.points('speed', { difficulty: 'easy', seconds: 2, normal: 8 })).toBe(11);
    expect(modes.points('speed', { difficulty: 'hard', seconds: 4, normal: 15 })).toBe(12);
    expect(modes.points('roulette', { difficulty: 'easy', seconds: 2, normal: 8 })).toBe(8);
  });
  test('sudden death ends when only one misses; both right or both wrong goes on', () => {
    expect(modes.endsNow('sudden', { isCorrect: false, otherAnswer: { isCorrect: true } })).toBe(true);
    expect(modes.endsNow('sudden', { isCorrect: true, otherAnswer: { isCorrect: true } })).toBe(false);
    expect(modes.endsNow('sudden', { isCorrect: false, otherAnswer: { isCorrect: false } })).toBe(false);
    expect(modes.endsNow('sudden', { isCorrect: false, otherAnswer: null })).toBe(false);
    expect(modes.endsNow('speed', { isCorrect: false, otherAnswer: { isCorrect: true } })).toBe(false);
  });
  test('sudden death: the one who did not miss wins, even with fewer points', () => {
    const m = match('sudden', [30, 40]);
    const answersBy = {
      1: [{ questionId: 'q1', isCorrect: true }, { questionId: 'q2', isCorrect: true }],
      99: [{ questionId: 'q1', isCorrect: true }, { questionId: 'q2', isCorrect: false }],
    };
    expect(modes.winner('sudden', m, answersBy)).toBe(1);
  });
  test('the boss wins a tie; a clear score decides as usual', () => {
    expect(modes.winner('boss', match('boss', [40, 40]), {})).toBe(99);
    expect(modes.winner('boss', match('boss', [50, 40]), {})).toBeNull();
    expect(modes.winner('speed', match('speed', [40, 40]), {})).toBeNull();
  });
  test('the app is told the clock and rules', () => {
    expect(modes.publicMode('speed')).toEqual(expect.objectContaining({ id: 'speed', clock: 5 }));
    expect(modes.publicMode('nope')).toBeNull();
  });
});

describe('which ways to play are open', () => {
  test('each opens at its road level', () => {
    expect(p.gate({ xp: XP_AT(3) }, 'roulette', NOW)).toEqual({ locked: 4 });
    expect(p.gate({ xp: XP_AT(4) }, 'roulette', NOW)).toEqual({});
    expect(p.gate({ xp: XP_AT(14) }, 'speed', NOW)).toEqual({ locked: 15 });
    expect(p.gate({ xp: XP_AT(25) }, 'sudden', NOW)).toEqual({});
    expect(p.gate({ xp: 0 }, 'nonsense', NOW)).toEqual({ off: true });
  });
  test('the ladder starts with Zara and names the step', () => {
    expect(p.gate({ xp: XP_AT(12) }, 'ladder', NOW)).toEqual({ opponentKey: 'zara', ladderStep: 0, ladderOf: 6 });
    expect(p.gate({ xp: XP_AT(12), play: { ladder: { step: 3 } } }, 'ladder', NOW)).toEqual(expect.objectContaining({ opponentKey: 'leo', ladderStep: 3 }));
  });
});

describe('the survival ladder', () => {
  const after = (row, g) => p.afterGame({ row: { ...row }, gain: { tokens: [] } }, { mode: 'ladder', ...g }, NOW);
  test('a win moves you up a step; a loss ends the climb and keeps your best', () => {
    let res = after({}, { won: true, ladderStep: 0 });
    expect(res.row.play.ladder).toEqual(expect.objectContaining({ step: 1, best: 1 }));
    expect(res.gain.tokens).toContainEqual(expect.objectContaining({ t: 'ladder', step: 1, won: true, next: 'kemi' }));
    res = after(res.row, { won: true, ladderStep: 1 });
    res = after(res.row, { won: false, ladderStep: 2 });
    expect(res.row.play.ladder).toEqual(expect.objectContaining({ step: 0, best: 2, runs: 1 }));
    expect(res.gain.tokens).toContainEqual(expect.objectContaining({ t: 'ladder', won: false, best: 2 }));
  });
  test('beating all six wins the trophy and starts a new climb', () => {
    const res = after({ play: { ladder: { step: 5, best: 5 } } }, { won: true, ladderStep: 5 });
    expect(res.row.play.ladder).toEqual(expect.objectContaining({ step: 0, best: 6, runs: 1 }));
    expect(res.row.trophies).toContain('ladder');
  });
  test('an old game finishing late changes nothing', () => {
    const res = after({ play: { ladder: { step: 3, best: 3 } } }, { won: false, ladderStep: 1 });
    expect(res.row.play.ladder).toEqual(expect.objectContaining({ step: 3, best: 3 }));
    expect(res.gain.tokens).toEqual([]);
  });
});

describe('the boss of the week', () => {
  test('a new boss each Monday, the same all week', () => {
    expect(p.bossKeyOf('2026-12-21')).toBe('chidi');
    expect(p.bossKeyOf('2026-12-28')).toBe('sage');
    expect(p.gate({}, 'boss', NOW)).toEqual({ opponentKey: 'chidi' });
  });
  test('3 tries a day, then come back tomorrow', () => {
    let row = {};
    for (let i = 0; i < 3; i++) row = p.started(row, 'boss', NOW).row;
    const g = p.gate(row, 'boss', NOW);
    expect(g.noTries).toBe(true);
    expect(g.retryAfterSeconds).toBeGreaterThan(0);
    expect(p.gate(row, 'boss', NOW + 86_400_000)).toEqual({ opponentKey: 'chidi' });
  });
  test('beating the boss gives the Legendary boss card and the trophy, once a week', () => {
    const res = p.afterGame({ row: { play: { boss: { day: '2026-12-23', tries: 1 } } }, gain: { tokens: [] } }, { mode: 'boss', won: true, aiKey: 'chidi' }, NOW);
    expect(res.row.cards['boss-chidi']).toBe(1);
    expect(res.row.trophies).toContain('boss');
    expect(p.gate(res.row, 'boss', NOW)).toEqual({ beaten: true });
  });
  test('a boss game never gives the normal cast card', () => {
    const g = { won: true, ai: true, aiKey: 'chidi', aiLevel: 'genius', correct: 6, bestRun: 3, fastest: 4, category: 'Science', total: 10, mode: 'boss' };
    const res = c.afterGame(model.applyGame(null, g, NOW), g, NOW);
    expect(res.row.cards.chidi).toBeUndefined();
  });
  test('losing says how many tries are left', () => {
    const res = p.afterGame({ row: { play: { boss: { day: '2026-12-23', tries: 2 } } }, gain: { tokens: [] } }, { mode: 'boss', won: false, aiKey: 'chidi' }, NOW);
    expect(res.gain.tokens).toContainEqual({ t: 'boss', key: 'chidi', won: false, left: 1 });
  });
});

describe('reaction words', () => {
  test('GG for everyone, more as you climb', () => {
    expect(p.wordsFor(1)).toEqual(['GG']);
    expect(p.wordsFor(3)).toEqual(['GG', 'Good one', 'Wow']);
    expect(p.wordsFor(11)).toEqual(['GG', 'Good one', 'Wow', 'Too easy', 'Rematch?']);
  });
});

describe('sending a reaction', () => {
  const QuizMatch = require('../models/QuizMatch');
  const reactions = require('../modules/quizClimb/reactions');
  const climb = require('../modules/quizClimb');
  const ws = () => {
    const sent = [];
    return { sent, userRoom: (id) => `u${id}`, io: { to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }) } };
  };
  beforeEach(() => {
    reactions._reset();
    QuizMatch.findByPk.mockReset();
    jest.spyOn(climb, 'wordsOf').mockResolvedValue(['GG', 'Good one', 'Wow']);
  });
  const lobbyGame = (status = 'active', matchType = 'lobby') => ({ id: 'm1', status, matchType, participants: [{ userId: 1 }, { userId: 2 }] });

  test('reaches the other player, and only them', async () => {
    QuizMatch.findByPk.mockResolvedValue(lobbyGame());
    const w = ws();
    await reactions.send(w, 1, { matchId: 'm1', word: 'GG' });
    expect(w.sent).toEqual([{ room: 'u2', event: 'quiz_reaction', payload: { matchId: 'm1', from: 1, word: 'GG' } }]);
  });
  test('typed text, a locked word, a stranger or a finished game are dropped', async () => {
    const w = ws();
    QuizMatch.findByPk.mockResolvedValue(lobbyGame());
    await reactions.send(w, 1, { matchId: 'm1', word: 'you are bad' });
    await reactions.send(w, 1, { matchId: 'm1', word: 'Rematch?' });
    await reactions.send(w, 7, { matchId: 'm1', word: 'GG' });
    reactions._reset();
    QuizMatch.findByPk.mockResolvedValue(lobbyGame('completed'));
    await reactions.send(w, 1, { matchId: 'm1', word: 'GG' });
    reactions._reset();
    QuizMatch.findByPk.mockResolvedValue(lobbyGame('active', 'tournament'));
    await reactions.send(w, 1, { matchId: 'm1', word: 'GG' });
    expect(w.sent).toEqual([]);
  });
  test('one every 1.5 seconds', async () => {
    QuizMatch.findByPk.mockResolvedValue(lobbyGame());
    const w = ws();
    await reactions.send(w, 1, { matchId: 'm1', word: 'GG' });
    await reactions.send(w, 1, { matchId: 'm1', word: 'Wow' });
    expect(w.sent).toHaveLength(1);
  });
  test('never throws', async () => {
    QuizMatch.findByPk.mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(reactions.send(ws(), 1, { matchId: 'm1', word: 'GG' })).resolves.toBeUndefined();
  });
});
