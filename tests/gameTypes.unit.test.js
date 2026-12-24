'use strict';
/**
 * Types of game between people (modules/gameTypes). The key promises: a normal
 * game never has a type, AI games never pick one up here, the games are free,
 * and BOTH players need the type's level.
 */
jest.mock('../config/db', () => ({ query: jest.fn(async () => []), transaction: async (fn) => fn({}), random: () => 'random' }));
jest.mock('../middleware/authMiddleware', () => (req, res, next) => next());

const mockGate = jest.fn();
jest.mock('../modules/quizClimb', () => ({
  modeGate: (...a) => mockGate(...a),
  play: { MODES: [{ id: 'roulette', at: 4 }, { id: 'ladder', at: 12 }, { id: 'speed', at: 15 }, { id: 'sudden', at: 25 }] },
}));

const gameTypes = require('../modules/gameTypes');

const LEVELS = { 1: 30, 2: 30, 3: 10, 4: 2 };
const AT = { roulette: 4, speed: 15, sudden: 25 };
beforeEach(() => {
  mockGate.mockReset();
  mockGate.mockImplementation(async (userId, type) => (LEVELS[userId] >= AT[type] ? {} : { locked: AT[type] }));
});

describe('which games have a type', () => {
  test('a normal game, an AI game and a made-up type have none', () => {
    expect(gameTypes.ofMatch({ participants: [{ userId: 1 }, { userId: 2 }] })).toBeNull();
    expect(gameTypes.ofMatch({ participants: [{ userId: 1, gameType: 'speed' }, { userId: 9, isBot: true }] })).toBeNull();
    expect(gameTypes.ofMatch({ participants: [{ userId: 1, gameType: 'ladder' }] })).toBeNull();
    expect(gameTypes.ofMatch({ participants: [{ userId: 1, gameType: 'boss' }] })).toBeNull();
    expect(gameTypes.ofMatch({})).toBeNull();
    expect(gameTypes.ofMatch({ participants: [{ userId: 1, gameType: 'sudden' }, { userId: 2 }] })).toBe('sudden');
  });
  test('what the app gets: name, clock and rules', () => {
    expect(gameTypes.publicType('speed')).toMatchObject({ id: 'speed', name: 'Speed round', clock: 5 });
    expect(gameTypes.publicType('nope')).toBeNull();
  });
});

describe('making a challenge with a type', () => {
  const ok = { type: 'speed', wagerAmount: 0, challengerId: 1, opponentId: 2 };
  test('free, for one player, both at the level: allowed', async () => {
    await expect(gameTypes.checkChallenge(ok)).resolves.toBeUndefined();
  });
  test('points on it, no player, or an unknown type: refused', async () => {
    await expect(gameTypes.checkChallenge({ ...ok, wagerAmount: 10 })).rejects.toMatchObject({ code: 'GAME_TYPE_FREE' });
    await expect(gameTypes.checkChallenge({ ...ok, opponentId: null })).rejects.toMatchObject({ code: 'GAME_TYPE_NEEDS_PLAYER' });
    await expect(gameTypes.checkChallenge({ ...ok, type: 'boss' })).rejects.toMatchObject({ code: 'GAME_TYPE_UNKNOWN' });
  });
  test('either player below the level: refused, saying who', async () => {
    await expect(gameTypes.checkChallenge({ ...ok, challengerId: 3 })).rejects.toThrow('Speed round opens at level 15.');
    await expect(gameTypes.checkChallenge({ ...ok, opponentId: 3 })).rejects.toThrow(/other player hasn’t reached level 15/);
    await expect(gameTypes.checkChallenge({ ...ok, type: 'roulette', opponentId: 3 })).resolves.toBeUndefined();
  });
  test('types switched off: refused', async () => {
    mockGate.mockResolvedValue({ off: true });
    await expect(gameTypes.checkChallenge(ok)).rejects.toMatchObject({ code: 'GAME_TYPE_OFF' });
  });
});

describe('what two players can play together', () => {
  test('each type shows who has it open', async () => {
    const { off, types } = await gameTypes.forPair(1, 3);
    expect(off).toBe(false);
    expect(types.map((t) => [t.id, t.at, t.mine, t.theirs])).toEqual([
      ['roulette', 4, true, true], ['speed', 15, true, false], ['sudden', 25, true, false],
    ]);
  });
  test('switched off: nothing to show', async () => {
    mockGate.mockResolvedValue({ off: true });
    expect(await gameTypes.forPair(1, 2)).toEqual({ off: true, types: [] });
  });
});

describe('a game picked up again', () => {
  test('a normal game gets nothing extra', async () => {
    const qs = [{ id: 'q1' }];
    expect(await gameTypes.resumeInfo({ participants: [{ userId: 1 }, { userId: 2 }] }, qs)).toEqual({});
    expect(qs).toEqual([{ id: 'q1' }]);
  });
  test('a typed game gets its type', async () => {
    expect(await gameTypes.resumeInfo({ participants: [{ userId: 1, gameType: 'speed' }, { userId: 2 }] }, []))
      .toEqual({ mode: expect.objectContaining({ id: 'speed' }) });
  });
});
