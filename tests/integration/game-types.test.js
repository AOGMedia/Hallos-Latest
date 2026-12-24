/**
 * Types of game between people (modules/gameTypes) on the real database:
 * Category roulette, Speed round and Sudden death. Free, both players need the
 * level, and they count on the record. A normal challenge must not change at all.
 */
const { RUN, query, makeUser, closeDb } = require('./helpers/client');
const { config } = require('./helpers/config');

Object.assign(process.env, {
  DB_HOST: config.db.host,
  DB_PORT: String(config.db.port),
  DB_USER: config.db.user,
  DB_PASS: config.db.password,
  DB_NAME: config.db.name,
});

// No Redis here: everyone counts as online.
jest.mock('../../services/activeUserTracker', () => ({ isUserActive: jest.fn(async () => true) }));
// Season road levels, set per test: userId -> level ('off' = types switched off).
const mockLevels = {};
jest.mock('../../modules/quizClimb', () => {
  const AT = { roulette: 4, ladder: 12, speed: 15, sudden: 25 };
  return {
    play: { MODES: Object.entries(AT).map(([id, at]) => ({ id, at })) },
    modeGate: async (userId, mode) => {
      const level = mockLevels[userId] ?? 1;
      if (level === 'off') return { off: true };
      return level >= AT[mode] ? {} : { locked: AT[mode] };
    },
    gameEnded: () => {},
  };
});
const sequelize = require('../../config/db');
const wallet = require('../../services/quizWalletService');
const lobby = require('../../services/lobbyService');

jest.setTimeout(60000);

let ada;
let bola;
let categoryId;
let otherCategoryId;

const balances = async () => [await wallet.getBalance(ada.id), await wallet.getBalance(bola.id)];
const matchRow = async (id) => (await query('SELECT status, winner_id, participants, questions, category_id FROM quiz_matches WHERE id = $1', [id])).rows[0];
const wins = async (u) => (await query('SELECT lobby_stats FROM user_quiz_stats WHERE user_id = $1', [u.id])).rows[0]?.lobby_stats?.wins ?? 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emitted = (spy, event) => spy.mock.calls.filter((c) => c[1] === event).map((c) => c[2]);

async function category(name, levels) {
  const id = (await query(
    `INSERT INTO quiz_categories (id, name, is_active, question_count, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, true, $2, NOW(), NOW()) RETURNING id`,
    [`${name} ${RUN}`, levels.length]
  )).rows[0].id;
  for (let i = 0; i < levels.length; i += 1) {
    await query(
      `INSERT INTO quiz_questions (id, category_id, question_text, options, correct_answer, difficulty, usage_count, created_by, is_active, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 'a', $5, 0, $4, true, NOW(), NOW())`,
      [id, `${name} question ${i} ${RUN}`, JSON.stringify({ a: 'One', b: 'Two', c: 'Three', d: 'Four' }), ada.id, levels[i]]
    );
  }
  return id;
}

const MIX = ['easy', 'easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard', 'hard', 'hard', 'hard'];
let waitSpy;

beforeAll(async () => {
  ada = await makeUser({ firstname: 'Ada' });
  bola = await makeUser({ firstname: 'Bola' });
  for (const u of [ada, bola]) {
    await wallet.recordTransaction(u.id, 'admin_adjustment', 1000, { description: 'test credit' });
  }
  categoryId = await category('Types', MIX);
  otherCategoryId = await category('Types other', MIX);
});

beforeEach(() => {
  mockLevels[ada.id] = 30;
  mockLevels[bola.id] = 30;
  waitSpy = jest.spyOn(lobby, '_emitToUserDurable').mockImplementation(() => {});
  jest.spyOn(lobby, '_emitToUser').mockImplementation(() => {});
});

afterEach(async () => {
  jest.restoreAllMocks();
  await query(
    `UPDATE quiz_matches SET status = 'cancelled'
     WHERE status IN ('pending', 'active') AND challenger_id = ANY($1::int[])`,
    [[ada.id, bola.id]]
  );
});

afterAll(async () => {
  await sequelize.close();
  await closeDb();
});

const send = (gameType, { wager = 0, category: cat = categoryId } = {}) =>
  lobby.createChallenge(ada.id, wager, cat, bola.id, { gameType });

describe('a normal challenge is unchanged', () => {
  test('no type anywhere: not stored, not sent, not in the answer', async () => {
    const before = await balances();
    const { challengeId } = await lobby.createChallenge(ada.id, 50, categoryId, bola.id);
    const sent = emitted(waitSpy, 'challenge_received')[0];
    expect(sent).not.toHaveProperty('gameType');
    expect(sent.categoryName).toBe(`Types ${RUN}`);
    expect((await matchRow(challengeId)).participants[0]).not.toHaveProperty('gameType');
    const board = await lobby.getChallenges({ excludeUserId: bola.id, onlyForMe: true });
    expect(board.challenges.find((c) => c.id === challengeId)).not.toHaveProperty('gameType');
    const res = await lobby.acceptChallenge(challengeId, bola.id);
    expect(res).not.toHaveProperty('mode');
    expect(res.questions).toHaveLength(10);
    expect(res.questions[0]).not.toHaveProperty('category');
    expect(await balances()).toEqual([before[0] - 50, before[1] - 50]);
    const resumed = await lobby.getActiveMatchForUser(bola.id);
    expect(resumed).not.toHaveProperty('mode');
  });

  test('normal games still need a category and can still change points', async () => {
    await expect(lobby.createChallenge(ada.id, 0, null, bola.id)).rejects.toThrow(/categoryId is required/);
    const { challengeId } = await lobby.createChallenge(ada.id, 20, categoryId, bola.id);
    await expect(lobby.counterOffer(challengeId, bola.id, 10)).resolves.toBeTruthy();
  });
});

describe('making a typed challenge', () => {
  test('free only, for one player', async () => {
    await expect(send('speed', { wager: 10 })).rejects.toThrow(/free for now/);
    await expect(lobby.createChallenge(ada.id, 0, categoryId, null, { gameType: 'speed' })).rejects.toThrow(/Pick a player/);
    await expect(send('ladder')).rejects.toThrow(/doesn’t exist/);
  });

  test('both players need the level', async () => {
    mockLevels[ada.id] = 10;
    await expect(send('speed')).rejects.toThrow('Speed round opens at level 15.');
    mockLevels[ada.id] = 30;
    mockLevels[bola.id] = 20;
    await expect(send('sudden')).rejects.toThrow(/other player hasn’t reached level 25/);
    await expect(send('speed')).resolves.toMatchObject({ success: true });
  });

  test('switched off: refused', async () => {
    mockLevels[ada.id] = 'off';
    await expect(send('roulette')).rejects.toThrow(/isn’t available right now/);
  });

  test('the type is stored, sent to the other player and on their board; points can\'t be changed', async () => {
    const before = await balances();
    const { challengeId } = await send('speed');
    expect((await matchRow(challengeId)).participants[0].gameType).toBe('speed');
    const sent = emitted(waitSpy, 'challenge_received')[0];
    expect(sent.gameType).toMatchObject({ id: 'speed', name: 'Speed round', clock: 5 });
    expect(sent.wagerAmount).toBe(0);
    const board = await lobby.getChallenges({ excludeUserId: bola.id, onlyForMe: true });
    expect(board.challenges.find((c) => c.id === challengeId).gameType).toMatchObject({ id: 'speed' });
    await expect(lobby.counterOffer(challengeId, bola.id, 10)).rejects.toThrow(/free, so there are no points to change/);
    expect((await matchRow(challengeId)).status).toBe('pending');
    expect(await balances()).toEqual(before);
  });
});

describe('accepting a typed challenge', () => {
  test('the other player must still have the level', async () => {
    const { challengeId } = await send('speed');
    mockLevels[bola.id] = 14;
    await expect(lobby.acceptChallenge(challengeId, bola.id)).rejects.toThrow('Speed round opens at level 15.');
    expect((await matchRow(challengeId)).status).toBe('pending');
  });

  test('both players get the type; a reload keeps it', async () => {
    const { challengeId } = await send('speed');
    const res = await lobby.acceptChallenge(challengeId, bola.id);
    expect(res.mode).toMatchObject({ id: 'speed', clock: 5 });
    expect(res.questions).toHaveLength(10);
    const resumed = await lobby.getActiveMatchForUser(ada.id);
    expect(resumed.mode).toMatchObject({ id: 'speed' });
  });

  test('category roulette: no category, a mix of categories with their names', async () => {
    const { challengeId } = await send('roulette', { category: null });
    expect((await matchRow(challengeId)).category_id).toBeNull();
    expect(emitted(waitSpy, 'challenge_received')[0].categoryName).toBe('Every question a surprise');
    const res = await lobby.acceptChallenge(challengeId, bola.id);
    expect(res.mode).toMatchObject({ id: 'roulette' });
    expect(res.questions).toHaveLength(10);
    expect(res.questions.every((q) => typeof q.category === 'string' && q.category.length > 0)).toBe(true);
    const resumed = await lobby.getActiveMatchForUser(bola.id);
    expect(resumed.questions.every((q) => typeof q.category === 'string')).toBe(true);
  });

  test('sudden death: more questions than a normal game', async () => {
    const { challengeId } = await send('sudden');
    const res = await lobby.acceptChallenge(challengeId, bola.id);
    expect(res.questions.length).toBeGreaterThan(10);
  });
});

describe('playing', () => {
  const answer = (matchId, user, qid, right, seconds) =>
    lobby.submitAnswer(matchId, user.id, qid, right ? 'a' : 'b', Date.now(), { answerSeconds: seconds });

  test('speed round: a fast right answer scores the speed points', async () => {
    const { challengeId } = await send('speed');
    const { questions } = await lobby.acceptChallenge(challengeId, bola.id);
    const q = questions[0];
    const res = await answer(challengeId, ada, q.id, true, 2);
    const base = { easy: 5, medium: 8, hard: 12 }[q.difficulty];
    expect(res.pointsEarned).toBe(base + 6);
  });

  test('sudden death: ends as soon as only one misses, and counts on the record', async () => {
    const winsBefore = await wins(ada);
    const { challengeId } = await send('sudden');
    const { questions } = await lobby.acceptChallenge(challengeId, bola.id);
    // Both right on the first, then Bola misses alone on the second.
    await answer(challengeId, ada, questions[0].id, true, 4);
    await answer(challengeId, bola, questions[0].id, true, 1);
    await answer(challengeId, ada, questions[1].id, true, 6);
    await answer(challengeId, bola, questions[1].id, false, 1);
    for (let i = 0; i < 40 && (await matchRow(challengeId)).status !== 'completed'; i += 1) await sleep(100);
    const row = await matchRow(challengeId);
    expect(row.status).toBe('completed');
    expect(row.winner_id).toBe(ada.id);
    expect(await wins(ada)).toBe(winsBefore + 1);
  });

  test('a normal game with the same answers does not end early', async () => {
    const { challengeId } = await lobby.createChallenge(ada.id, 0, otherCategoryId, bola.id);
    const { questions } = await lobby.acceptChallenge(challengeId, bola.id);
    await answer(challengeId, ada, questions[0].id, true, 4);
    await answer(challengeId, bola, questions[0].id, false, 1);
    await sleep(400);
    expect((await matchRow(challengeId)).status).toBe('active');
  });
});
