/**
 * Accepting a 1v1 lobby challenge while something else closes it. Accept used
 * to check "still open?" only at the start, then hold the points and start the
 * game regardless. So a cancel, decline or timeout landing in between refunded
 * the challenger, and the game started anyway with their points already back.
 * A double tap on Accept could also hold the acceptor's points twice, and if
 * the questions couldn't be loaded, the acceptor's held points never came back.
 *
 * Every test checks both wallets: whatever happens, nobody gains or loses points.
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
const sequelize = require('../../config/db');
const wallet = require('../../services/quizWalletService');
const lobby = require('../../services/lobbyService');

jest.setTimeout(60000);

let ada;
let bola;
let categoryId;
let emptyCategoryId;

const balances = async () => [await wallet.getBalance(ada.id), await wallet.getBalance(bola.id)];
const statusOf = async (id) => (await query('SELECT status FROM quiz_matches WHERE id = $1', [id])).rows[0].status;
const send = async (wager = 100, category = categoryId) => (await lobby.createChallenge(ada.id, wager, category, bola.id)).challengeId;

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

/** Whatever won, the money must match it. */
async function expectMoneyMatches(challengeId, before, wager) {
  const status = await statusOf(challengeId);
  const now = await balances();
  if (status === 'active') {
    expect(now).toEqual([before[0] - wager, before[1] - wager]);
  } else {
    expect(['cancelled', 'expired']).toContain(status);
    expect(now).toEqual(before);
  }
  return status;
}

beforeAll(async () => {
  ada = await makeUser({ firstname: 'Ada' });
  bola = await makeUser({ firstname: 'Bola' });
  for (const u of [ada, bola]) {
    await wallet.recordTransaction(u.id, 'admin_adjustment', 1000, { description: 'test credit' });
  }
  categoryId = await category('Accept', ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard', 'easy', 'medium']);
  emptyCategoryId = await category('Accept empty', ['easy']);
});

beforeEach(() => {
  jest.spyOn(lobby, '_emitToUserDurable').mockImplementation(() => {});
  jest.spyOn(lobby, '_emitToUser').mockImplementation(() => {});
});

afterEach(async () => {
  jest.restoreAllMocks();
  // Close whatever a test left open, so the next one doesn't see busy players.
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

test('a plain accept still starts the game with both points held', async () => {
  const before = await balances();
  const id = await send();
  const res = await lobby.acceptChallenge(id, bola.id);
  expect(res.matchId).toBe(id);
  expect(res.questions).toHaveLength(10);
  expect(res.startTime).toBeInstanceOf(Date);
  expect(await statusOf(id)).toBe('active');
  expect(await balances()).toEqual([before[0] - 100, before[1] - 100]);
});

// The exact moment that went wrong: Ada cancels while Bola's points are being held.
for (const [what, close] of [
  ['Ada cancels', (id) => lobby.cancelChallenge(id, ada.id)],
  ['it runs out', (id) => lobby.expireChallenge(id)],
]) {
  test(`${what} while Bola is accepting: no game, and both get their points back`, async () => {
    const before = await balances();
    const id = await send();
    const realEscrow = wallet.escrowFunds.bind(wallet);
    jest.spyOn(wallet, 'escrowFunds').mockImplementationOnce(async (...args) => {
      const held = await realEscrow(...args);
      await close(id);
      return held;
    });
    await expect(lobby.acceptChallenge(id, bola.id)).rejects.toThrow('Challenge is no longer available');
    expect(await statusOf(id)).not.toBe('active');
    expect(await balances()).toEqual(before);
  });
}

test('Bola declines on one screen while accepting on another: one wins, money matches', async () => {
  const before = await balances();
  const id = await send();
  await Promise.allSettled([lobby.acceptChallenge(id, bola.id), lobby.declineChallenge(id, bola.id)]);
  await expectMoneyMatches(id, before, 100);
});

test('a double tap on Accept holds Bola\'s points once', async () => {
  const before = await balances();
  const id = await send();
  const results = await Promise.allSettled([lobby.acceptChallenge(id, bola.id), lobby.acceptChallenge(id, bola.id)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await statusOf(id)).toBe('active');
  expect(await balances()).toEqual([before[0] - 100, before[1] - 100]);
});

test('cancel and accept at the same moment, many times: the money always matches who won', async () => {
  const seen = new Set();
  for (let i = 0; i < 6; i += 1) {
    const before = await balances();
    const id = await send(25);
    const order = i % 2 ? [() => lobby.cancelChallenge(id, ada.id), () => lobby.acceptChallenge(id, bola.id)]
      : [() => lobby.acceptChallenge(id, bola.id), () => lobby.cancelChallenge(id, ada.id)];
    await Promise.allSettled(order.map((f) => f()));
    seen.add(await expectMoneyMatches(id, before, 25));
    await query("UPDATE quiz_matches SET status = 'completed' WHERE id = $1 AND status = 'active'", [id]);
    if (await statusOf(id) === 'completed') {
      // Give the held points back by hand so the next round starts clean.
      await wallet.refundEscrow(id, [{ userId: ada.id, amount: 25 }, { userId: bola.id, amount: 25 }]);
    }
  }
  expect(seen.size).toBeGreaterThan(0);
});

test('if the questions can\'t be loaded, no points are taken from Bola', async () => {
  const before = await balances();
  const id = await send(100, emptyCategoryId);
  await expect(lobby.acceptChallenge(id, bola.id)).rejects.toThrow(/Insufficient/);
  expect(await statusOf(id)).toBe('pending');
  expect(await balances()).toEqual([before[0] - 100, before[1]]);
  await lobby.cancelChallenge(id, ada.id);
  expect(await balances()).toEqual(before);
});

test('a free challenge accepted after a cancel moves nothing', async () => {
  const before = await balances();
  const id = await send(0);
  await lobby.cancelChallenge(id, ada.id);
  await expect(lobby.acceptChallenge(id, bola.id)).rejects.toThrow('Challenge is no longer available');
  expect(await balances()).toEqual(before);
});
