'use strict';
/**
 * Morgan clubs (modules/quizClubs) against an in-memory stand-in for the
 * quiz_clubs table: the club follows the MP held, a drop starts a quiet
 * grace, the warning waits an hour, getting back in time keeps the club,
 * and only an expired grace moves the player down.
 */

const mockRows = new Map();
let mockBalance = 0;
const HOUR = 3600_000;

const mockQuery = jest.fn(async (sql, opts = {}) => {
  const r = opts.replacements || {};
  if (/CREATE (TABLE|INDEX)/.test(sql)) return [];
  if (/COUNT\(\*\)::int AS n FROM quiz_clubs/.test(sql)) return [{ n: 1 }];
  if (/INSERT INTO quiz_clubs \(user_id\) VALUES/.test(sql)) {
    if (!mockRows.has(r.id)) mockRows.set(r.id, { user_id: r.id, club: null, since: null, grace_from: null, grace_until: null, grace_told: false });
    return [];
  }
  if (/SELECT \* FROM quiz_clubs/.test(sql)) return [{ ...mockRows.get(r.id) }];
  if (/UPDATE quiz_clubs SET/.test(sql)) {
    const row = mockRows.get(r.id);
    const now = Date.now();
    if (/club = :target/.test(sql)) Object.assign(row, { club: r.target, since: new Date(now) });
    if (/grace_from = NULL/.test(sql)) Object.assign(row, { grace_from: null, grace_until: null, grace_told: false });
    if (/grace_from = NOW\(\)/.test(sql)) Object.assign(row, { grace_from: new Date(now), grace_until: new Date(now + 3 * 24 * HOUR), grace_told: false });
    if (/SET grace_told = true/.test(sql)) row.grace_told = true;
    return [{ ...row }];
  }
  if (/SELECT user_id, club FROM quiz_clubs/.test(sql)) return [...mockRows.values()].filter((x) => r.ids.includes(x.user_id) && x.club);
  return [];
});

jest.mock('../config/db', () => ({ query: (...a) => mockQuery(...a), transaction: async (fn) => fn({}) }));
jest.mock('../middleware/authMiddleware', () => (req, res, next) => next());
jest.mock('../services/quizWalletService', () => ({ getBalance: async () => mockBalance }));
const mockSafely = jest.fn();
jest.mock('../modules/quizNotify', () => ({ safely: (...a) => mockSafely(...a) }));
jest.mock('../services/websocketManager', () => ({ serverPlayers: new Map([[900, () => {}]]) }));

const clubs = require('../modules/quizClubs');
const told = () => mockSafely.mock.calls.map(([event]) => event);
/** Moves the stored grace back in time, as if hours had passed. */
const age = (id, hours) => {
  const row = mockRows.get(id);
  if (row.grace_from) row.grace_from = new Date(row.grace_from.getTime() - hours * HOUR);
  if (row.grace_until) row.grace_until = new Date(row.grace_until.getTime() - hours * HOUR);
};

beforeAll(() => clubs.ensure());
beforeEach(() => { mockRows.clear(); mockSafely.mockClear(); mockBalance = 0; });

test('the club is the highest one the MP reaches', () => {
  expect(clubs.clubFor(999)).toBeNull();
  expect(clubs.clubFor(1000)).toBe('insider');
  expect(clubs.clubFor(9999)).toBe('elite');
  expect(clubs.clubFor(10000)).toBe('royal');
  expect(clubs.clubFor(75000)).toBe('icon');
});

test('reaching a club joins it and says welcome once', async () => {
  mockBalance = 5200;
  const s = await clubs.check(7);
  expect(s.club).toBe('elite');
  expect(s.next).toEqual({ id: 'royal', at: 10000, need: 4800 });
  expect(told()).toEqual(['clubJoined']);
  await clubs.check(7);
  expect(told()).toEqual(['clubJoined']);
});

test('a drop keeps the club, quietly at first, then warns once after an hour', async () => {
  mockBalance = 1200; await clubs.check(7);
  mockSafely.mockClear();
  mockBalance = 700; // put 500 into a game
  const s = await clubs.check(7);
  expect(s.club).toBe('insider');
  expect(s.grace.need).toBe(300);
  expect(told()).toEqual([]);

  age(7, 2);
  await clubs.check(7);
  expect(told()).toEqual(['clubGrace']);
  expect(mockSafely.mock.calls[0][1]).toMatchObject({ name: 'Insider', at: 1000, short: 300 });
  await clubs.check(7);
  expect(told()).toEqual(['clubGrace']);
});

test('winning the MP back inside the first hour changes nothing and says nothing', async () => {
  mockBalance = 1200; await clubs.check(7); mockSafely.mockClear();
  mockBalance = 700; await clubs.check(7);
  mockBalance = 1700; const s = await clubs.check(7);
  expect(s.club).toBe('insider');
  expect(s.grace).toBeNull();
  expect(told()).toEqual([]);
});

test('getting back after the warning keeps the club, and says so', async () => {
  mockBalance = 1200; await clubs.check(7); mockSafely.mockClear();
  mockBalance = 700; await clubs.check(7); age(7, 2); await clubs.check(7);
  mockBalance = 1000; const s = await clubs.check(7);
  expect(s.grace).toBeNull();
  expect(told()).toEqual(['clubGrace', 'clubKept']);
});

test('when the grace runs out the player moves down to the club they still reach', async () => {
  mockBalance = 10500; await clubs.check(7); mockSafely.mockClear();
  mockBalance = 6000; await clubs.check(7);
  age(7, 73);
  const s = await clubs.check(7);
  expect(s.club).toBe('elite');
  expect(told()).toEqual(['clubDropped']);
  expect(mockSafely.mock.calls[0][1]).toMatchObject({ name: 'Royal', to: 'Elite' });
});

test('lists read only stored clubs', async () => {
  mockBalance = 1500; await clubs.check(7);
  mockBalance = 200; await clubs.check(8);
  expect(await clubs.clubsOf(['7', 8, 'x', -1])).toEqual({ 7: 'insider' });
});

test('MP moving schedules one check, and never for AI players', () => {
  jest.useFakeTimers();
  const spy = jest.spyOn(global, 'setTimeout');
  clubs.changed(900);
  clubs.changed(7); clubs.changed(7); clubs.changed(7);
  expect(spy).toHaveBeenCalledTimes(1);
  jest.clearAllTimers(); spy.mockRestore(); jest.useRealTimers();
});
