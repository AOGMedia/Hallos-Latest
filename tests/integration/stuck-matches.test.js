/**
 * A 1v1 game left "active" by a server restart mid-game blocked both players
 * from every new game ("You're still in a game") and kept their wagers held.
 * The sweep closes such games after 30 minutes and gives each player back
 * exactly what they put in. Fresh games and finished games are left alone. AI games
 * the AI runner couldn't close are closed after 20 minutes, with no money moved.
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
const sequelize = require('../../config/db');
const wallet = require('../../services/quizWalletService');
const { sweepStuckMatches } = require('../../services/stuckMatchSweeper');

jest.setTimeout(60000);

let a;
let b;
let categoryId;

const balance = (userId) => wallet.getBalance(userId);
const statusOf = async (id) => (await query('SELECT status FROM quiz_matches WHERE id = $1', [id])).rows[0].status;

async function makeMatch({ minutesAgo, wager = 50, status = 'active' }) {
  const participants = [a, b].map((u) => ({ userId: u.id, wagerAmount: wager, status: 'active', score: 0, completionTime: null, answers: [] }));
  const { rows: [row] } = await query(
    `INSERT INTO quiz_matches (id, match_type, category_id, participants, questions, question_start_times, status,
                               escrow_amount, challenger_id, opponent_id, started_at, created_at, updated_at)
     VALUES (gen_random_uuid(), 'lobby', $1, $2, '[]', '{}', $3, $4, $5, $6,
             NOW() - make_interval(mins => $7), NOW() - make_interval(mins => $7), NOW())
     RETURNING id`,
    [categoryId, JSON.stringify(participants), status, wager * 2, a.id, b.id, minutesAgo]
  );
  if (wager > 0) {
    await wallet.escrowFunds(a.id, wager, row.id);
    await wallet.escrowFunds(b.id, wager, row.id);
  }
  return row.id;
}

beforeAll(async () => {
  a = await makeUser({ firstname: 'Stuck' });
  b = await makeUser({ firstname: 'Held' });
  for (const u of [a, b]) {
    await wallet.recordTransaction(u.id, 'admin_adjustment', 500, { description: 'test credit' });
  }
  categoryId = (await query(
    `INSERT INTO quiz_categories (id, name, is_active, question_count, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, true, 0, NOW(), NOW()) RETURNING id`,
    [`Stuck ${RUN}`]
  )).rows[0].id;
  await require('../../modules/quizBots/storage/ensureTables').ensureTables();
});

afterAll(async () => {
  await sequelize.close();
  await closeDb();
});

test('an abandoned game is closed and both players get their wager back, once', async () => {
  const before = [await balance(a.id), await balance(b.id)];
  const stuck = await makeMatch({ minutesAgo: 45 });
  expect([await balance(a.id), await balance(b.id)]).toEqual([before[0] - 50, before[1] - 50]);

  await sweepStuckMatches();
  expect(await statusOf(stuck)).toBe('cancelled');
  expect([await balance(a.id), await balance(b.id)]).toEqual(before);

  // A second pass changes nothing.
  await sweepStuckMatches();
  expect([await balance(a.id), await balance(b.id)]).toEqual(before);
});

test('a game being played right now is left alone', async () => {
  const live = await makeMatch({ minutesAgo: 5 });
  const held = [await balance(a.id), await balance(b.id)];
  await sweepStuckMatches();
  expect(await statusOf(live)).toBe('active');
  expect([await balance(a.id), await balance(b.id)]).toEqual(held);
  await query("UPDATE quiz_matches SET status = 'completed' WHERE id = $1", [live]);
});

test('a free game with nothing held is simply closed', async () => {
  const before = [await balance(a.id), await balance(b.id)];
  const free = await makeMatch({ minutesAgo: 60, wager: 0 });
  await sweepStuckMatches();
  expect(await statusOf(free)).toBe('cancelled');
  expect([await balance(a.id), await balance(b.id)]).toEqual(before);
});

test('a game that already paid out is closed without moving money again', async () => {
  const paid = await makeMatch({ minutesAgo: 50 });
  await wallet.releaseEscrow(paid, a.id, 100);
  const after = [await balance(a.id), await balance(b.id)];
  await sweepStuckMatches();
  expect(await statusOf(paid)).toBe('cancelled');
  expect([await balance(a.id), await balance(b.id)]).toEqual(after);
});

test('finished games are never touched', async () => {
  const done = await makeMatch({ minutesAgo: 90, wager: 0, status: 'completed' });
  await sweepStuckMatches();
  expect(await statusOf(done)).toBe('completed');
});

async function makeAiGame(minutesAgo) {
  const id = await makeMatch({ minutesAgo, wager: 0 });
  await query(
    `INSERT INTO quiz_bot_matches (match_id, persona_key, bot_user_id, human_user_id, runner_id, lease_until)
     VALUES ($1, 'leo', $2, $3, 'some-server', NOW() + interval '20 seconds')`,
    [id, b.id, a.id]
  );
  return id;
}
const botRow = async (id) => (await query('SELECT status, end_reason, runner_id FROM quiz_bot_matches WHERE match_id = $1', [id])).rows[0];

test('an AI game stuck for over 20 minutes is closed, and the AI runner lets it go', async () => {
  const before = [await balance(a.id), await balance(b.id)];
  const stuck = await makeAiGame(25);
  await sweepStuckMatches();
  expect(await statusOf(stuck)).toBe('cancelled');
  expect(await botRow(stuck)).toMatchObject({ status: 'ended', end_reason: 'stuck', runner_id: null });
  expect([await balance(a.id), await balance(b.id)]).toEqual(before);
});

test('an AI game still within its time is left to the AI runner', async () => {
  const fresh = await makeAiGame(10);
  await sweepStuckMatches();
  expect(await statusOf(fresh)).toBe('active');
  expect((await botRow(fresh)).status).toBe('active');
  await query("UPDATE quiz_matches SET status = 'completed' WHERE id = $1", [fresh]);
  await query("UPDATE quiz_bot_matches SET status = 'ended' WHERE match_id = $1", [fresh]);
});
