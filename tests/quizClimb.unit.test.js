'use strict';
/**
 * The climb (modules/quizClimb): missions, streak and shields, chests, the
 * week and XP levels, as plain rules; then the game hook against an
 * in-memory stand-in for quiz_climb, which counts each finished game once,
 * skips players who left early and AI accounts, and never throws.
 */

const mockRows = new Map();
const mockAnswers = [];
const mockQuery = jest.fn(async (sql, opts = {}) => {
  const r = opts.replacements || {};
  if (/CREATE (TABLE|INDEX)/.test(sql)) return [];
  if (/INSERT INTO quiz_climb \(user_id\)/.test(sql)) { if (!mockRows.has(r.id)) mockRows.set(r.id, { user_id: r.id, xp: 0, day: null, week: null }); return []; }
  if (/SELECT \* FROM quiz_climb/.test(sql)) return mockRows.has(r.id) ? [{ ...mockRows.get(r.id) }] : [];
  if (/UPDATE quiz_climb SET/.test(sql)) {
    const row = { user_id: r.id };
    for (const [k, v] of Object.entries(r)) if (k !== 'id') row[k] = typeof v === 'string' && /^[[{n]/.test(v) && k !== 'day' && k !== 'week' && k !== 'last_day' ? JSON.parse(v) : v;
    mockRows.set(r.id, row);
    return [];
  }
  return [];
});
jest.mock('../config/db', () => ({ query: (...a) => mockQuery(...a), transaction: async (fn) => fn({}) }));
jest.mock('../middleware/authMiddleware', () => (req, res, next) => next());
jest.mock('../models/QuizMatchAnswer', () => ({ findAll: async ({ where }) => mockAnswers.filter((a) => a.matchId === where.matchId) }));
const mockEmit = jest.fn();
jest.mock('../services/websocketManager', () => ({
  serverPlayers: new Map([[900, () => {}]]),
  userRoom: (id) => `user:${id}`,
  io: { to: (room) => ({ emit: (ev, data) => mockEmit(room, ev, data) }) },
}));
jest.mock('../modules/quizNotify', () => ({ safely: jest.fn() }));

const climb = require('../modules/quizClimb');
const m = climb.model;

const DAY = 86_400_000;
const at = (day, hour = 12) => Date.parse(`${day}T${String(hour - 1).padStart(2, '0')}:00:00Z`); // Lagos hour
const game = (over = {}) => ({ won: false, ai: true, aiKey: 'zara', aiLevel: 'rookie', correct: 5, bestRun: 2, fastest: 4, ...over });
const play = (row, day, over) => m.applyGame(row, game(over), at(day)).row;

describe('days follow Lagos time', () => {
  test('a new day starts at midnight in Lagos, not UTC', () => {
    expect(m.dayOf(Date.parse('2026-12-23T22:59:00Z'))).toBe('2026-12-23');
    expect(m.dayOf(Date.parse('2026-12-23T23:00:00Z'))).toBe('2026-12-24');
  });
  test('weeks start on Monday', () => {
    expect(m.weekOf('2026-12-23')).toBe('2026-12-21'); // a Wednesday
    expect(m.weekOf('2026-12-27')).toBe('2026-12-21'); // Sunday
    expect(m.weekOf('2026-12-28')).toBe('2026-12-28'); // Monday
  });
});

describe('missions', () => {
  test('three a day, one of each kind, the same for everyone and different the next day', () => {
    const a = m.missionsFor('2026-12-23');
    expect(a).toHaveLength(3);
    expect(m.POOL.play).toContain(a[0]);
    expect(m.POOL.win).toContain(a[1]);
    expect(m.POOL.skill).toContain(a[2]);
    expect(m.missionsFor('2026-12-24').map((x) => x.id)).not.toEqual(a.map((x) => x.id));
  });
  test('every finished game gives 10 XP, a win 10 more', () => {
    expect(m.applyGame(null, game(), at('2026-12-23')).gain.xp).toBeGreaterThanOrEqual(10);
    const lost = m.applyGame(null, game({ correct: 0, bestRun: 0, fastest: null }), at('2026-12-23')).gain;
    const won = m.applyGame(null, game({ won: true, correct: 0, bestRun: 0, fastest: null }), at('2026-12-23')).gain;
    expect(won.xp - lost.xp).toBeGreaterThanOrEqual(10);
  });
  test('a mission pays its XP once, and "in a row" keeps the best game instead of adding up', () => {
    const day = '2026-12-23';
    const run = m.POOL.skill.find((x) => x.id === 'run5');
    const ms = m.missionsFor(day);
    // Find a day whose skill mission is run5, to test "best".
    let d = day; for (let i = 0; i < 30 && m.missionsFor(d)[2].id !== 'run5'; i++) d = new Date(Date.parse(d) + DAY).toISOString().slice(0, 10);
    expect(m.missionsFor(d)[2]).toBe(run);
    let row = play(null, d, { bestRun: 3 });
    row = play(row, d, { bestRun: 2 });
    expect(row.progress.run5).toBe(3);
    const done = m.applyGame(row, game({ bestRun: 6 }), at(d));
    expect(done.row.progress.run5).toBe(5);
    expect(done.gain.tokens.some((t) => t.t === 'mission')).toBe(true);
    const again = m.applyGame(done.row, game({ bestRun: 9 }), at(d));
    expect(again.gain.tokens.some((t) => t.t === 'mission')).toBe(false);
    expect(ms).toHaveLength(3);
  });
  test('missions start again the next day', () => {
    const row = play(null, '2026-12-23');
    const next = m.roll(row, at('2026-12-24'));
    expect(next.progress).toEqual({});
    expect(next.chest_opened).toBe(false);
  });
});

describe('the daily chest', () => {
  const finishAll = (day) => {
    let row = null;
    for (let i = 0; i < 6; i++) row = play(row, day, { won: true, ai: i % 2 === 0, aiLevel: 'genius', aiKey: 'sage', correct: 10, bestRun: 10, fastest: 1 });
    return row;
  };
  test('opens only when all three missions are done, once a day, for 50 XP', () => {
    const day = '2026-12-23';
    expect(m.openChest(play(null, day), 'daily', at(day))).toBeNull();
    const row = finishAll(day);
    expect(m.view(row, at(day)).chest.ready).toBe(true);
    const out = m.openChest(row, 'daily', at(day));
    expect(out.opened.xp).toBe(50);
    expect(out.row.xp).toBe(row.xp + 50);
    expect(m.openChest(out.row, 'daily', at(day))).toBeNull();
    expect(m.view(out.row, at(day)).chest).toMatchObject({ ready: false, opened: true });
  });
});

describe('the streak', () => {
  test('the first game of each day adds a day; more games that day do not', () => {
    let row = play(null, '2026-12-21');
    row = play(row, '2026-12-21');
    expect(row.streak).toBe(1);
    row = play(row, '2026-12-22');
    expect(row.streak).toBe(2);
    expect(m.view(row, at('2026-12-22')).streak).toMatchObject({ days: 2, playedToday: true, alive: true });
    expect(m.view(row, at('2026-12-23')).streak).toMatchObject({ days: 2, playedToday: false, alive: true });
  });
  test('a missed day with no shield starts it again at 1', () => {
    let row = play(null, '2026-12-21');
    row = play(row, '2026-12-22');
    expect(m.view(row, at('2026-12-24')).streak.days).toBe(0);
    row = play(row, '2026-12-24');
    expect(row.streak).toBe(1);
  });
  test('7 days give a shield and a streak chest; the shield saves one missed day', () => {
    let row = null;
    for (let i = 0; i < 7; i++) row = play(row, new Date(Date.parse('2026-12-01') + i * DAY).toISOString().slice(0, 10));
    expect(row.streak).toBe(7);
    expect(row.shields).toBe(1);
    expect(row.streak_chests).toBe(1);
    // Miss 2026-12-08, play on the 9th.
    expect(m.view(row, at('2026-12-09')).streak).toMatchObject({ days: 7, alive: true });
    const saved = m.applyGame(row, game(), at('2026-12-09'));
    expect(saved.row.streak).toBe(8);
    expect(saved.row.shields).toBe(0);
    expect(saved.gain.tokens.some((t) => t.t === 'saved')).toBe(true);
    const chest = m.openChest(saved.row, 'streak', at('2026-12-09'));
    expect(chest.opened.xp).toBe(100);
    expect(m.openChest(chest.row, 'streak', at('2026-12-09'))).toBeNull();
  });
});

describe('the week', () => {
  test('different AI players beaten count once each; the goal pays once', () => {
    let row = null;
    for (const key of ['zara', 'zara', 'kemi', 'tunde', 'leo']) row = play(row, '2026-12-22', { won: true, aiKey: key });
    expect(row.weekly.beat).toEqual(['zara', 'kemi', 'tunde', 'leo']);
    const out = m.applyGame(row, game({ won: true, aiKey: 'sage', aiLevel: 'genius' }), at('2026-12-22'));
    expect(out.gain.tokens.some((t) => t.t === 'weekly' && t.id === 'w2')).toBe(true);
    expect(out.row.weekly_done).toContain('w2');
    const again = m.applyGame(out.row, game({ won: true, aiKey: 'chidi' }), at('2026-12-22'));
    expect(again.gain.tokens.some((t) => t.t === 'weekly')).toBe(false);
  });
  test('a person beaten is not an AI player', () => {
    const row = play(null, '2026-12-22', { won: true, ai: false, aiKey: null });
    expect(row.weekly.beat || []).toEqual([]);
    expect(row.weekly.wins).toBe(1);
  });
  test('a new week starts on Monday', () => {
    const row = play(null, '2026-12-27', { won: true });
    expect(m.roll(row, at('2026-12-28')).weekly).toEqual({});
  });
});

describe('levels', () => {
  test('250 XP a level, and the result says when a level is reached', () => {
    expect(m.levelOf(0)).toBe(1);
    expect(m.levelOf(249)).toBe(1);
    expect(m.levelOf(250)).toBe(2);
    const out = m.applyGame({ xp: 245, day: '2026-12-23', week: '2026-12-21' }, game({ correct: 0, bestRun: 0, fastest: null }), at('2026-12-23'));
    expect(out.gain.tokens).toContainEqual({ t: 'level', n: 2 });
  });
});

test('summarise reads right answers, the best run and the fastest right answer', () => {
  expect(m.summarise([
    { isCorrect: true, responseTime: 4 }, { isCorrect: true, responseTime: 2.5 }, { isCorrect: false, responseTime: 1 },
    { isCorrect: true, responseTime: 6 },
  ])).toEqual({ correct: 3, bestRun: 2, fastest: 2.5 });
});

describe('after a game (gameEnded)', () => {
  beforeAll(() => climb.ensure());
  beforeEach(() => { mockRows.clear(); mockAnswers.length = 0; mockEmit.mockClear(); });
  const flush = () => new Promise((r) => setImmediate(() => setImmediate(r))).then(() => new Promise((r) => setTimeout(r, 20)));
  const answersFor = (matchId, userId, n) => { for (let i = 0; i < n; i++) mockAnswers.push({ matchId, userId, isCorrect: i % 2 === 0, responseTime: 3 }); };

  test('both people move on; the winner gets more; their screens are told', async () => {
    const match = { id: 'm1', questions: [1, 2, 3], participants: [{ userId: 1 }, { userId: 2 }] };
    answersFor('m1', 1, 3); answersFor('m1', 2, 3);
    climb.gameEnded(match, 1);
    await flush();
    expect(mockRows.get(1).xp).toBeGreaterThan(mockRows.get(2).xp);
    expect(mockRows.get(1).last_gain.matchId).toBe('m1');
    expect(mockEmit).toHaveBeenCalledWith('user:1', 'quiz_climb', expect.objectContaining({ matchId: 'm1' }));
  });

  test('a game is counted once, even if told twice', async () => {
    const match = { id: 'm2', questions: [1, 2], participants: [{ userId: 3 }, { userId: 900, isBot: true, personaKey: 'zara' }] };
    answersFor('m2', 3, 2);
    climb.gameEnded(match, 3); await flush();
    const xp = mockRows.get(3).xp;
    climb.gameEnded(match, 3); await flush();
    expect(mockRows.get(3).xp).toBe(xp);
    expect(mockRows.has(900)).toBe(false); // the AI player has no climb
    expect(mockRows.get(3).weekly.beat).toEqual(['zara']);
  });

  test('someone who did not answer every question gets nothing', async () => {
    const match = { id: 'm3', questions: [1, 2, 3], participants: [{ userId: 4 }, { userId: 5 }] };
    answersFor('m3', 4, 3); answersFor('m3', 5, 1);
    climb.gameEnded(match, 4); await flush();
    expect(mockRows.has(4)).toBe(true);
    expect(mockRows.has(5)).toBe(false);
  });

  test('if the album and road step fails, missions and XP are still saved', async () => {
    const spy = jest.spyOn(climb.collection, 'afterGame').mockImplementationOnce(() => { throw new Error('album broke'); });
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    answersFor('m5', 7, 2);
    climb.gameEnded({ id: 'm5', questions: [1, 2], participants: [{ userId: 7 }, { userId: 900, isBot: true, personaKey: 'zara' }] }, 7);
    await flush();
    expect(mockRows.get(7).xp).toBeGreaterThanOrEqual(20);
    expect(mockRows.get(7).last_gain.matchId).toBe('m5');
    spy.mockRestore(); quiet.mockRestore();
  });

  test('a beaten AI player\'s card lands in the album', async () => {
    answersFor('m6', 8, 2);
    climb.gameEnded({ id: 'm6', questions: [1, 2], participants: [{ userId: 8 }, { userId: 900, isBot: true, personaKey: 'kemi' }] }, 8);
    await flush();
    expect(mockRows.get(8).cards).toEqual({ kemi: 1 });
  });

  test('a failure inside never reaches the game', async () => {
    mockQuery.mockImplementationOnce(async () => { throw new Error('db down'); });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    answersFor('m4', 6, 1);
    expect(() => climb.gameEnded({ id: 'm4', questions: [1], participants: [{ userId: 6 }] }, 6)).not.toThrow();
    await flush();
    spy.mockRestore();
  });
});
