'use strict';
/**
 * Stage 4 of the climb: album, trophies, category ranks, the season road,
 * your look and league moves, as plain rules; then through the game hook,
 * where a failure in these parts must leave missions and XP counted.
 */
jest.mock('../config/db', () => ({ query: jest.fn(async () => []), transaction: async (fn) => fn({}) }));
jest.mock('../middleware/authMiddleware', () => (req, res, next) => next());

const model = require('../modules/quizClimb/model');
const c = require('../modules/quizClimb/collection');
const { settleGroup } = require('../modules/quizClimb/league');

const DAY = '2026-12-23';
const at = (hour = 12) => Date.parse(`${DAY}T${String(hour - 1).padStart(2, '0')}:00:00Z`);
const game = (over = {}) => ({ won: true, ai: true, aiKey: 'zara', aiLevel: 'rookie', correct: 6, bestRun: 3, fastest: 4, category: 'Science', total: 10, ...over });
const play = (row, over, now = at()) => { const g = game(over); return c.afterGame(model.applyGame(row, g, now), g, now); };
const kinds = (res) => res.gain.tokens.map((t) => t.t);

describe('cards', () => {
  test('beating an AI player gives their card; again gives a copy; 3 make Gold', () => {
    let res = play(null);
    expect(res.row.cards.zara).toBe(1);
    expect(res.gain.tokens).toContainEqual(expect.objectContaining({ t: 'card', id: 'zara', fresh: true }));
    res = play(res.row); res = play(res.row);
    expect(res.row.cards.zara).toBe(3);
    expect(res.gain.tokens).toContainEqual(expect.objectContaining({ t: 'card', id: 'zara', gold: true }));
  });
  test('losing, or beating a person, gives no card', () => {
    expect(play(null, { won: false }).row.cards).toEqual({});
    expect(play(null, { ai: false, aiKey: null }).row.cards).toEqual({});
  });
  test('chests pick a card you do not have, while there is one', () => {
    const r = c.fill({ cards: {} });
    const pool = c.CARDS.filter((x) => x.chest).map((x) => x.id);
    for (const id of pool.slice(0, -1)) r.cards[id] = 1;
    const last = pool[pool.length - 1];
    expect(c.chestCard(r, 0.5)).toBe(last);
    r.cards[last] = 1;
    expect(pool).toContain(c.chestCard(r, 0.3)); // all owned: a copy
  });
  test('the streak chest gives Blaze first, plus a chest card', () => {
    const o = model.openChest({ day: DAY, week: '2026-12-21', streak_chests: 1 }, 'streak', at());
    c.afterChest(o, 'streak', () => 0.1);
    expect(o.opened.cards.map((x) => x.id)[0]).toBe('blaze');
    expect(o.opened.cards).toHaveLength(2);
  });
  test('finishing a set says so and opens its reward', () => {
    let r = { cards: { zara: 1, kemi: 1, tunde: 1, leo: 1, chidi: 1 } };
    const res = play(r, { aiKey: 'sage', aiLevel: 'genius' });
    expect(res.gain.tokens).toContainEqual(expect.objectContaining({ t: 'set', id: 'cast' }));
    expect(res.row.trophies).toContain('sweep');
    expect(c.owns(res.row, 'title', 'Cast Collector', null)).toBe(true);
    r = res.row;
    expect(c.collectionView(r, null).sets.find((s) => s.id === 'cast').done).toBe(true);
  });
});

describe('trophies', () => {
  test('first win, giant killer, perfect game, once each', () => {
    const res = play(null, { aiKey: 'sage', aiLevel: 'genius', correct: 10 });
    expect(res.row.trophies).toEqual(expect.arrayContaining(['first', 'genius', 'perfect']));
    const again = play(res.row, { aiKey: 'sage', aiLevel: 'genius', correct: 10 });
    expect(kinds(again).filter((k) => k === 'trophy')).toHaveLength(0);
  });
  test('a win after midnight in Lagos is the hidden night owl', () => {
    expect(play(null, {}, at(3)).row.trophies).toContain('night');
    expect(play(null, {}, at(12)).row.trophies).not.toContain('night');
  });
  test('hidden trophies stay hidden until earned', () => {
    const v = c.collectionView({}, null);
    expect(v.trophies.find((t) => t.id === 'night')).toMatchObject({ got: false, name: 'Hidden' });
  });
});

describe('category ranks', () => {
  test('right answers add up per category and a new rank is announced', () => {
    let res = play(null, { correct: 10, category: 'History' });
    res = play(res.row, { correct: 10, category: 'History' });
    expect(res.row.mastery.History).toBe(20);
    expect(res.gain.tokens).toContainEqual({ t: 'mastery', category: 'History', tier: 'Bronze' });
  });
  test('Master opens the Master Mind trophy and title', () => {
    const res = play({ mastery: { Art: 295 } }, { correct: 6, category: 'Art' });
    expect(res.row.trophies).toContain('master');
    expect(c.owns(res.row, 'title', 'Master Mind', null)).toBe(true);
  });
});

describe('the season road', () => {
  test('reaching a level opens its stop: a card at 2, a chest at 9', () => {
    const r = c.fill({ cards: {}, xp: 0 });
    const tokens = [];
    c.levelRewards(r, 0, model.LEVEL_XP * 8, tokens); // level 1 -> 9
    expect(r.cards.wren).toBe(1);
    expect(r.cards.jade).toBe(1);
    expect(r.road_chests).toBe(1);
    expect(tokens).toContainEqual(expect.objectContaining({ t: 'unlock', level: 4, kind: 'mode', soon: false }));
  });
  test('a road chest opens once for 50 XP and a card', () => {
    const row = { day: DAY, week: '2026-12-21', road_chests: 1, xp: 100, cards: {} };
    const out = c.openRoadChest(row, at(), () => 0.2);
    expect(out.opened.xp).toBe(50);
    expect(out.opened.cards).toHaveLength(1);
    expect(c.openRoadChest(out.row, at())).toBeNull();
  });
  test('past level 30, a crown every 500 XP', () => {
    const top = 29 * model.LEVEL_XP;
    expect(c.crownsOf(top - 1)).toBe(0);
    expect(c.crownsOf(top)).toBe(1);
    expect(c.crownsOf(top + 1000)).toBe(3);
  });
});

describe('your look', () => {
  test('only what you own can be worn; level items open with the level', () => {
    expect(c.wear({ xp: 0 }, 'frame', 'Gold edge', null)).toBeNull();
    expect(c.wear({ xp: 7 * model.LEVEL_XP }, 'frame', 'Gold edge', null).row.look.frame).toBe('Gold edge');
    expect(c.wear({ xp: 99999 }, 'frame', 'Made up', null)).toBeNull();
  });
  test('a club item falls back to the default when the club is gone', () => {
    const row = { xp: 0, look: { frame: 'Royal' } };
    expect(c.lookOf(row, 'icon').frame).toBe('Royal');
    expect(c.lookOf(row, 'elite').frame).toBe('None');
    expect(c.lookOf(row, null).frame).toBe('None');
  });
});

describe('league weeks', () => {
  const group = (n, tier = 1) => Array.from({ length: n }, (_, i) => ({ user_id: i + 1, tier, xp: 100 - i }));
  test('top 3 move up, bottom 3 move down in a full group', () => {
    const out = settleGroup(group(12));
    expect(out.filter((x) => x.move === 1).map((x) => x.place)).toEqual([1, 2, 3]);
    expect(out.filter((x) => x.move === -1).map((x) => x.place)).toEqual([10, 11, 12]);
  });
  test('a small group: nobody moves down; nobody moves up with no XP', () => {
    const out = settleGroup([{ user_id: 1, tier: 1, xp: 40 }, { user_id: 2, tier: 1, xp: 0 }]);
    expect(out.map((x) => x.move)).toEqual([1, 0]);
  });
  test('Bronze never moves down, Legend never moves up', () => {
    expect(settleGroup(group(12, 0)).every((x) => x.to >= 0)).toBe(true);
    expect(settleGroup(group(12, 4)).filter((x) => x.place <= 3).every((x) => x.to === 4)).toBe(true);
  });
});

test('a fresh player sees the whole album, road and locker', () => {
  const v = c.collectionView(null, null);
  expect(v.cards).toHaveLength(30);
  expect(v.road).toHaveLength(30);
  expect(v.look).toEqual(c.DEFAULT_LOOK);
  expect(v.items.title[0]).toMatchObject({ name: 'Rookie', owned: true });
  expect(v.league).toMatchObject({ tier: 0, name: 'Bronze' });
});
