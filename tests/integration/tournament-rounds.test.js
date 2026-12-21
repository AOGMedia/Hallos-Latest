/**
 * When everyone has answered, a shared round is closed with each player's place
 * and time saved, and after a short break the next one starts. Someone who leaves
 * must never hold a round open: the prizes would never be paid.
 */
const { RUN, query, makeUser, getSuperAdmin, closeDb } = require('./helpers/client');
const { config } = require('./helpers/config');

Object.assign(process.env, {
  DB_HOST: config.db.host,
  DB_PORT: String(config.db.port),
  DB_USER: config.db.user,
  DB_PASS: config.db.password,
  DB_NAME: config.db.name,
});
const sequelize = require('../../config/db');
const tournaments = require('../../services/tournamentService');
require('../../models/quizIndex'); // links the models, as the server does

jest.setTimeout(60000);

const roundOf = async (id, n) =>
  (await query('SELECT * FROM quiz_tournament_rounds WHERE tournament_id = $1 AND round_number = $2', [id, n])).rows[0];
const waitFor = async (check) => {
  for (let i = 0; i < 50; i++) {
    const found = await check();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('It never happened');
};

let categoryId;
let admin;

async function begin(players, totalRounds, format = 'classic', entryFee = 0) {
  const hour = 60 * 60 * 1000;
  const made = await tournaments.createTournament(admin.id, {
    name: `Rounds ${RUN}`, format, entryFee, categoryId, totalRounds, minParticipants: 2,
    registrationDeadline: new Date(Date.now() + hour).toISOString(), startTime: new Date(Date.now() + 2 * hour).toISOString(),
  });
  const id = made.tournamentId || made.id || made.tournament.id;
  for (const p of players) await tournaments.registerParticipant(id, p.id);
  await tournaments.startTournament(id);
  return id;
}
/** Answers a whole round, the first `right` of them correctly. */
async function play(id, n, player, right) {
  const { questions } = await roundOf(id, n);
  for (const [i, q] of questions.entries()) await tournaments.submitAnswer(id, n, player.id, q, i < right ? 'b' : 'a', Date.now());
}

beforeAll(async () => {
  admin = await getSuperAdmin();
  ({ rows: [{ id: categoryId }] } = await query(
    `INSERT INTO quiz_categories (id, name, is_active, question_count, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, true, 12, NOW(), NOW()) RETURNING id`, [`Rounds ${RUN}`]));
  for (let i = 0; i < 12; i++) {
    await query(
      `INSERT INTO quiz_questions (id, category_id, question_text, options, correct_answer, difficulty, usage_count, created_by, is_active, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, '{"a":"1","b":"2"}', 'b', $4, 0, $3, true, NOW(), NOW())`,
      [categoryId, `Rounds ${RUN} ${i}`, admin.id, ['easy', 'medium', 'hard'][i % 3]]);
  }
});

afterAll(async () => {
  await sequelize.close();
  await closeDb();
});

it('saves every place and time when a round ends', async () => {
  const [a, b] = [await makeUser({ firstname: 'Low' }), await makeUser({ firstname: 'High' })];
  const id = await begin([a, b], 1);
  await play(id, 1, a, 3);
  await play(id, 1, b, 9);
  const round = await waitFor(async () => { const r = await roundOf(id, 1); return r.status === 'completed' && r; });
  const entry = (u) => round.participants.find((p) => p.userId === u.id);
  expect([entry(b).rank, entry(a).rank]).toEqual([1, 2]);
  expect(entry(a).completionTime).toBeGreaterThan(0);
});

const statusOf = async (id) => (await query('SELECT status FROM quiz_tournaments WHERE id = $1', [id])).rows[0].status;
const three = () => Promise.all(['A', 'B', 'C'].map((firstname) => makeUser({ firstname })));
const finished = (id) => waitFor(async () => (await statusOf(id)) === 'completed');
const placesOf = async (id) =>
  (await query('SELECT user_id FROM quiz_tournament_participants WHERE tournament_id = $1 AND placement IS NOT NULL ORDER BY placement', [id])).rows.map((r) => r.user_id);

it('someone leaves first, then the others finish', async () => {
  const [a, b, c] = await three();
  const id = await begin([a, b, c], 1);
  await play(id, 1, a, 3);
  await play(id, 1, c, 9); // well ahead, then leaves
  await tournaments.forfeitTournament(id, c.id);
  await play(id, 1, b, 5);
  await finished(id);
  await waitFor(async () => (await placesOf(id)).length === 3);
  expect(await placesOf(id)).toEqual([b.id, a.id, c.id]);
  const { participants } = await tournaments.getTournamentLeaderboard(id);
  expect(participants.map((p) => p.userId)).toEqual([b.id, a.id, c.id]); // the standings agree with the prizes
});

it('the others finish first, then the last one leaves', async () => {
  const [a, b, c] = await three();
  const id = await begin([a, b, c], 1);
  await play(id, 1, a, 3);
  await play(id, 1, b, 5);
  await tournaments.forfeitTournament(id, c.id);
  await finished(id);
});

it('the last answer and someone leaving at the same moment still end the round', async () => {
  for (let i = 0; i < 5; i++) {
    const [a, b] = await three();
    const id = await begin([a, b], 1);
    const { questions } = await roundOf(id, 1);
    for (const q of questions.slice(1)) await tournaments.submitAnswer(id, 1, a.id, q, 'b', Date.now());
    await Promise.all([tournaments.submitAnswer(id, 1, a.id, questions[0], 'b', Date.now()), tournaments.forfeitTournament(id, b.id)]);
    await finished(id);
    expect((await placesOf(id))[0]).toBe(a.id);
  }
});

it('a round already frozen by someone who left is closed by the clean-up', async () => {
  const [a, b, c] = await three();
  const id = await begin([a, b, c], 1);
  await play(id, 1, a, 3);
  await play(id, 1, b, 5);
  // Left before this was fixed: marked out, and nothing looked at the round again.
  await query("UPDATE quiz_tournament_participants SET status = 'eliminated' WHERE tournament_id = $1 AND user_id = $2", [id, c.id]);
  await query("UPDATE quiz_tournament_rounds SET started_at = NOW() - interval '20 minutes' WHERE tournament_id = $1", [id]);
  await tournaments.sweepStaleRounds();
  await finished(id);
});

it('the next round waits for the break, and someone leaving in round 2 does not freeze it', async () => {
  const [a, b, c] = await three();
  const id = await begin([a, b, c], 2);
  for (const p of [a, b, c]) await play(id, 1, p, 5);
  await waitFor(async () => (await roundOf(id, 1)).status === 'completed');
  await new Promise((r) => setTimeout(r, 2000));
  expect(await roundOf(id, 2)).toBeUndefined();
  await new Promise((r) => setTimeout(r, 4000));
  await waitFor(async () => (await roundOf(id, 2))?.status === 'active');
  await tournaments.forfeitTournament(id, c.id);
  await play(id, 2, a, 5);
  await play(id, 2, b, 8);
  await finished(id);
});

it('a server restart during the break loses nothing', async () => {
  const [a, b] = await three();
  const id = await begin([a, b], 2);
  const start = jest.spyOn(tournaments, '_startNextRound').mockResolvedValue(); // the timer that a restart would lose
  await play(id, 1, a, 5);
  await play(id, 1, b, 5);
  await waitFor(async () => start.mock.calls.length > 0);
  start.mockRestore();
  expect(await roundOf(id, 2)).toBeUndefined();
  await query("UPDATE quiz_tournaments SET updated_at = NOW() - interval '5 minutes' WHERE id = $1", [id]);
  await tournaments.sweepStuckTournamentStarts();
  expect((await roundOf(id, 2)).status).toBe('active');
});

it('speed points go by the time taken, without the moment the last answer is shown', async () => {
  const [a, b] = await three();
  const id = await begin([a, b], 1);
  const { questions } = await roundOf(id, 1);
  const now = jest.spyOn(Date, 'now');
  const began = Date.now();
  const at = (seconds) => now.mockReturnValue(began + seconds * 1000);
  const { rows } = await query('SELECT id, difficulty FROM quiz_questions WHERE id = ANY($1)', [questions]);
  const base = (q) => ({ easy: 5, medium: 8, hard: 12 })[rows.find((r) => r.id === q).difficulty];
  at(1);
  await tournaments.submitAnswer(id, 1, a.id, questions[0], 'b', began);
  at(1 + 1.5 + 4.6); // 4.6 s after it showed
  const quick = await tournaments.submitAnswer(id, 1, a.id, questions[1], 'b', began);
  expect(quick.pointsEarned).toBe(base(questions[1]) + 3);
  at(7.1 + 1.5 + 5.6);
  const slow = await tournaments.submitAnswer(id, 1, a.id, questions[2], 'b', began);
  now.mockRestore();
  expect(slow.pointsEarned).toBe(base(questions[2]));
});

describe('a knockout', () => {
  const lobby = require('../../services/lobbyService');
  const wallet = require('../../services/quizWalletService');
  const matchOf = async (id, n) => (await query('SELECT * FROM quiz_matches WHERE tournament_id = $1 AND round_number = $2', [id, n])).rows[0];
  const fight = async (match, userId, right) => {
    for (const [i, q] of match.questions.entries()) await lobby.submitAnswer(match.id, userId, q, i < right ? 'b' : 'a', Date.now(), {});
  };
  /** Three players: one match and a free pass, then the final. */
  async function toFinal() {
    const players = await three();
    for (const p of players) await wallet.recordTransaction(p.id, 'admin_adjustment', 1000, {});
    const id = await begin(players, undefined, 'knockout', 100);
    const first = await matchOf(id, 1);
    const [strong, weak] = [first.challenger_id, first.opponent_id];
    await fight(first, strong, 10);
    await fight(first, weak, 1);
    const rested = players.map((p) => p.id).find((x) => x !== strong && x !== weak);
    await new Promise((r) => setTimeout(r, 8500)); // the break
    const final = await waitFor(() => matchOf(id, 2));
    return { id, final, strong, weak, rested };
  }

  it('goes to whoever wins the final, even with fewer points overall, and so does first prize', async () => {
    const { id, final, strong, weak, rested } = await toFinal();
    await fight(final, rested, 9);
    await fight(final, strong, 7);
    await finished(id);
    await waitFor(async () => (await placesOf(id)).length === 3);
    expect(await placesOf(id)).toEqual([rested, strong, weak]);
    const { rows } = await query('SELECT user_id, prize_won FROM quiz_tournament_participants WHERE tournament_id = $1 ORDER BY placement', [id]);
    expect(rows.map((r) => Number(r.prize_won))).toEqual([180, 90, 30]);
    // 1000 plus the welcome points are the same for all three, so compare them.
    const [w, l] = [await wallet.getBalance(rested), await wallet.getBalance(strong)];
    expect(w - l).toBe(90);
  });

  it('still goes to the finalist who won both matches', async () => {
    const { id, final, strong, rested } = await toFinal();
    await fight(final, rested, 2);
    await fight(final, strong, 8);
    await finished(id);
    await waitFor(async () => (await placesOf(id)).length === 3);
    expect((await placesOf(id)).slice(0, 2)).toEqual([strong, rested]);
  });

  it('goes to the finalist who stayed when the other leaves', async () => {
    const { id, strong, rested } = await toFinal();
    await tournaments.forfeitTournament(id, strong);
    await finished(id);
    await waitFor(async () => (await placesOf(id)).length === 3);
    expect((await placesOf(id)).slice(0, 2)).toEqual([rested, strong]);
  });
});
