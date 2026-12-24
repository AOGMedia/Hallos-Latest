/**
 * Counter-offers on 1v1 lobby challenges. Ada challenges Bola; Bola answers
 * with different points. Before the fix every counter-offer was refused (Ada
 * still had her challenge open, so she counted as "already in a match"), and
 * the points held for Ada's challenge were never given back.
 *
 * Every step checks both wallets: Ada's hold comes back exactly once, Bola's
 * counter holds only his points, and accepting, declining or letting the
 * counter run out ends with the right money where it belongs.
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

// No Redis here: everyone counts as online unless a test says otherwise.
jest.mock('../../services/activeUserTracker', () => ({
  isUserActive: jest.fn(async () => true),
}));
const activeUserTracker = require('../../services/activeUserTracker');
const sequelize = require('../../config/db');
const wallet = require('../../services/quizWalletService');
const lobby = require('../../services/lobbyService');

jest.setTimeout(60000);

let ada;
let bola;
let cara;
let categoryId;
let sent;

const balances = async () => [await wallet.getBalance(ada.id), await wallet.getBalance(bola.id)];
const statusOf = async (id) => (await query('SELECT status FROM quiz_matches WHERE id = $1', [id])).rows[0].status;

beforeAll(async () => {
  ada = await makeUser({ firstname: 'Ada' });
  bola = await makeUser({ firstname: 'Bola' });
  cara = await makeUser({ firstname: 'Cara' });
  for (const u of [ada, bola, cara]) {
    await wallet.recordTransaction(u.id, 'admin_adjustment', 1000, { description: 'test credit' });
  }
  categoryId = (await query(
    `INSERT INTO quiz_categories (id, name, is_active, question_count, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, true, 10, NOW(), NOW()) RETURNING id`,
    [`Counter ${RUN}`]
  )).rows[0].id;
  const levels = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard', 'easy', 'medium'];
  for (let i = 0; i < levels.length; i += 1) {
    await query(
      `INSERT INTO quiz_questions (id, category_id, question_text, options, correct_answer, difficulty, usage_count, created_by, is_active, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 'a', $5, 0, $4, true, NOW(), NOW())`,
      [categoryId, `Counter question ${i} ${RUN}`, JSON.stringify({ a: 'One', b: 'Two', c: 'Three', d: 'Four' }), ada.id, levels[i]]
    );
  }
});

beforeEach(() => {
  sent = [];
  jest.spyOn(lobby, '_emitToUserDurable').mockImplementation((userId, event, payload) => sent.push({ userId, event, payload }));
  jest.spyOn(lobby, '_emitToUser').mockImplementation((userId, event, payload) => sent.push({ userId, event, payload }));
  activeUserTracker.isUserActive.mockImplementation(async () => true);
});

afterEach(async () => {
  jest.restoreAllMocks();
  // A failed test can leave a challenge open, which would make the next one
  // see a "busy" player. Close any left over (money is checked within each test).
  await query(
    `UPDATE quiz_matches SET status = 'cancelled'
     WHERE status IN ('pending', 'active') AND challenger_id = ANY($1::int[])`,
    [[ada.id, bola.id, cara.id]]
  );
});

afterAll(async () => {
  await sequelize.close();
  await closeDb();
});

/** Ada challenges Bola for 100; Bola counters with `amount`. */
async function counterOf(amount) {
  const before = await balances();
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  expect(await balances()).toEqual([before[0] - 100, before[1]]);
  const result = await lobby.counterOffer(challengeId, bola.id, amount);
  return { before, original: challengeId, counter: result.counterOfferId, result };
}

test('a counter-offer goes through, gives Ada her points back and holds only Bola\'s', async () => {
  const { before, original, counter } = await counterOf(200);

  expect(await statusOf(original)).toBe('cancelled');
  expect(await statusOf(counter)).toBe('pending');
  expect(await balances()).toEqual([before[0], before[1] - 200]);

  const told = sent.find((m) => m.event === 'challenge_counter');
  expect(told.userId).toBe(ada.id);
  expect(told.payload).toMatchObject({ challengeId: counter, originalChallengeId: original, newWagerAmount: 200 });
  expect(sent.find((m) => m.event === 'challenge_received' && m.userId === ada.id).payload).toMatchObject({ challengeId: counter, counterOf: original });

  // Clean up: Ada declines.
  await lobby.declineChallenge(counter, ada.id);
  expect(await balances()).toEqual(before);
});

test('Ada accepts the counter: both hold the new points and the game starts', async () => {
  const { before, counter } = await counterOf(150);
  const started = await lobby.acceptChallenge(counter, ada.id);
  expect(started.matchId).toBe(counter);
  expect(await statusOf(counter)).toBe('active');
  expect(await balances()).toEqual([before[0] - 150, before[1] - 150]);
  await query("UPDATE quiz_matches SET status = 'completed' WHERE id = $1", [counter]);
});

test('Ada declines the counter: everyone has exactly what they started with', async () => {
  const { before, counter } = await counterOf(50);
  await lobby.declineChallenge(counter, ada.id);
  expect(await statusOf(counter)).toBe('cancelled');
  expect(await balances()).toEqual(before);
  // Bola is told, so his screen stops waiting.
  expect(sent.some((m) => m.userId === bola.id && m.event === 'challenge_declined')).toBe(true);
});

test('the counter runs out: everyone has exactly what they started with', async () => {
  const { before, counter } = await counterOf(80);
  await lobby.expireChallenge(counter);
  expect(await statusOf(counter)).toBe('expired');
  expect(await balances()).toEqual(before);
});

test('a free counter-offer (0 points) works too', async () => {
  const { before, counter } = await counterOf(0);
  expect(await balances()).toEqual([before[0], before[1]]);
  await lobby.declineChallenge(counter, ada.id);
  expect(await balances()).toEqual(before);
});

test('two counters at once: one wins, Ada is refunded once', async () => {
  const before = await balances();
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  const results = await Promise.allSettled([
    lobby.counterOffer(challengeId, bola.id, 120),
    lobby.counterOffer(challengeId, bola.id, 130),
  ]);
  const won = results.filter((r) => r.status === 'fulfilled');
  expect(won).toHaveLength(1);
  const refunds = (await query(
    "SELECT COUNT(*)::int AS n FROM chuta_coin_transactions WHERE type = 'match_refund' AND metadata->>'matchId' = $1",
    [challengeId]
  )).rows[0].n;
  expect(refunds).toBe(1);
  const held = won[0].value.newWagerAmount;
  expect(await balances()).toEqual([before[0], before[1] - held]);
  await lobby.declineChallenge(won[0].value.counterOfferId, ada.id);
  expect(await balances()).toEqual(before);
});

test('a counter and a decline at once: Ada is refunded once', async () => {
  const before = await balances();
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  const results = await Promise.allSettled([
    lobby.counterOffer(challengeId, bola.id, 120),
    lobby.declineChallenge(challengeId, bola.id),
  ]);
  const refunds = (await query(
    "SELECT COUNT(*)::int AS n FROM chuta_coin_transactions WHERE type = 'match_refund' AND metadata->>'matchId' = $1",
    [challengeId]
  )).rows[0].n;
  expect(refunds).toBe(1);
  if (results[0].status === 'fulfilled') {
    await lobby.declineChallenge(results[0].value.counterOfferId, ada.id);
  }
  expect(await balances()).toEqual(before);
});

test('a cancel, a decline and the timeout at once: Ada is refunded once', async () => {
  const before = await balances();
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  await Promise.allSettled([
    lobby.cancelChallenge(challengeId, ada.id),
    lobby.declineChallenge(challengeId, bola.id),
    lobby.expireChallenge(challengeId),
  ]);
  const refunds = (await query(
    "SELECT COUNT(*)::int AS n FROM chuta_coin_transactions WHERE type = 'match_refund' AND metadata->>'matchId' = $1",
    [challengeId]
  )).rows[0].n;
  expect(refunds).toBe(1);
  expect(await balances()).toEqual(before);
});

test('if a refund fails, the challenge stays open so the timeout can still refund it', async () => {
  const before = await balances();
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  jest.spyOn(wallet, 'refundEscrow').mockRejectedValueOnce(new Error('db blip'));
  await expect(lobby.declineChallenge(challengeId, bola.id)).rejects.toThrow('db blip');
  expect(await statusOf(challengeId)).toBe('pending');
  await lobby.expireChallenge(challengeId);
  expect(await statusOf(challengeId)).toBe('expired');
  expect(await balances()).toEqual(before);
});

test('only the player it was sent to can counter it', async () => {
  const before = await balances();
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  await expect(lobby.counterOffer(challengeId, cara.id, 50)).rejects.toThrow('You are not the intended opponent');
  await expect(lobby.counterOffer(challengeId, ada.id, 50)).rejects.toThrow('Cannot counter-offer your own challenge');
  expect(await statusOf(challengeId)).toBe('pending');
  await lobby.declineChallenge(challengeId, bola.id);
  expect(await balances()).toEqual(before);
});

test('Ada went offline: nothing is closed and no money moves', async () => {
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  const held = await balances();
  activeUserTracker.isUserActive.mockImplementation(async (id) => Number(id) !== ada.id);
  await expect(lobby.counterOffer(challengeId, bola.id, 50)).rejects.toThrow('not currently online');
  expect(await statusOf(challengeId)).toBe('pending');
  expect(await balances()).toEqual(held);
  await lobby.declineChallenge(challengeId, bola.id);
});

test('Bola can\'t afford the counter: nothing is closed and no money moves', async () => {
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  const held = await balances();
  await expect(lobby.counterOffer(challengeId, bola.id, held[1] + 1)).rejects.toThrow('Insufficient balance');
  expect(await statusOf(challengeId)).toBe('pending');
  expect(await balances()).toEqual(held);
  await lobby.declineChallenge(challengeId, bola.id);
});

test('if sending the counter fails after the close, Ada is refunded and told it was declined', async () => {
  const before = await balances();
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  jest.spyOn(lobby, 'createChallenge').mockRejectedValueOnce(new Error('send failed'));
  await expect(lobby.counterOffer(challengeId, bola.id, 50)).rejects.toThrow('send failed');
  expect(await statusOf(challengeId)).toBe('cancelled');
  expect(await balances()).toEqual(before);
  expect(sent.find((m) => m.event === 'challenge_declined')).toMatchObject({
    userId: ada.id,
    payload: { challengeId, refundAmount: 100 },
  });
});

test('bad points are refused before anything happens', async () => {
  const { challengeId } = await lobby.createChallenge(ada.id, 100, categoryId, bola.id);
  for (const bad of [-5, 'abc', null]) {
    await expect(lobby.counterOffer(challengeId, bola.id, bad)).rejects.toThrow('non-negative');
  }
  expect(await statusOf(challengeId)).toBe('pending');
  await lobby.declineChallenge(challengeId, bola.id);
});
