/**
 * AI players, end to end against the real server and database: a player sees
 * the AI players, starts a free game, plays all ten questions while the AI
 * plays its side, and gets the side-by-side results. Nothing touches money,
 * stats or leaderboards.
 *
 * Also checks the saved-answers store (modules/quizBots/knowledge/store.js)
 * against real Postgres, and the staff health view. No AI service is called:
 * the test server has no keys.
 */
const { RUN, api, query, makeUser, makeStaff, getSuperAdmin, closeDb } = require('./helpers/client');
const { config } = require('./helpers/config');

// The store runs in this test process too, on the same throwaway database.
Object.assign(process.env, {
  DB_HOST: config.db.host,
  DB_PORT: String(config.db.port),
  DB_USER: config.db.user,
  DB_PASS: config.db.password,
  DB_NAME: config.db.name,
});
const store = require('../../modules/quizBots/knowledge/store');
const sequelize = require('../../config/db');

jest.setTimeout(240000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let admin;
let player;
let staff;
let category;
let questionIds;

const ledgerCount = async (userId) => Number((await query(
  'SELECT COUNT(*) FROM financial_transactions ft JOIN wallet_accounts wa ON wa.id = ft.wallet_id WHERE wa.user_id = $1', [userId])).rows[0].count);

async function setSetting(key, value) {
  const res = await api('PUT', `/api/admin/settings/${key}`, { token: admin.token, body: { value } });
  expect(res.status).toBe(200);
}

beforeAll(async () => {
  admin = await getSuperAdmin();
  player = await makeUser({ firstname: 'Ada' });
  staff = await makeStaff(['quiz.view']);

  const [cat] = (await query(
    `INSERT INTO quiz_categories (id, name, is_active, question_count, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, true, 12, NOW(), NOW()) RETURNING id, name`,
    [`AI Science ${RUN}`]
  )).rows;
  category = cat;
  const rows = [];
  const difficulties = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard', 'easy', 'medium'];
  for (let i = 0; i < difficulties.length; i++) {
    const r = await query(
      `INSERT INTO quiz_questions (id, category_id, question_text, options, correct_answer, difficulty, usage_count, created_by, is_active, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 0, $6, true, NOW(), NOW()) RETURNING id`,
      [category.id, `What is ${i} + ${i}? ${RUN}`, JSON.stringify({ a: String(i * 2), b: String(i * 2 + 1), c: String(i * 2 + 2), d: String(i * 2 + 3) }), 'a', difficulties[i], admin.id]
    );
    rows.push(r.rows[0].id);
  }
  questionIds = rows;
});

afterAll(async () => {
  await setSetting('quiz_bots_enabled', false).catch(() => {});
  await sequelize.close().catch(() => {});
  await closeDb();
});

describe('AI players', () => {
  test('hidden and refused while switched off', async () => {
    await setSetting('quiz_bots_enabled', false);
    const list = await api('GET', '/api/quiz/ai/opponents', { token: player.token });
    expect(list.status).toBe(200);
    expect(list.body.data).toMatchObject({ enabled: false, opponents: [] });

    const start = await api('POST', '/api/quiz/ai/matches', { token: player.token, body: { opponent: 'zara', categoryId: category.id } });
    expect(start.status).toBe(503);
    expect(start.body.code).toBe('AI_OFF');
  });

  test('a full free game against an AI player', async () => {
    await setSetting('quiz_bots_enabled', true);

    const list = await api('GET', '/api/quiz/ai/opponents', { token: player.token });
    expect(list.body.data.enabled).toBe(true);
    expect(list.body.data.opponents.map((o) => o.nickname)).toHaveLength(6);
    expect(new Set(list.body.data.opponents.map((o) => o.nickname)).size).toBe(6);
    expect(list.body.data.opponents[0]).not.toHaveProperty('speed');

    const statsBefore = (await query('SELECT lobby_stats FROM user_quiz_stats WHERE user_id = $1', [player.id])).rows[0] || null;
    const ledgerBefore = await ledgerCount(player.id);

    const start = await api('POST', '/api/quiz/ai/matches', { token: player.token, body: { opponent: 'kemi', categoryId: category.id } });
    expect(start.status).toBe(201);
    const game = start.body.data;
    expect(game.questions).toHaveLength(10);
    expect(game.questions[0]).not.toHaveProperty('correctAnswer');
    expect(game.opponent).toMatchObject({ key: 'kemi', isBot: true });

    // The summary isn't available until the game is over.
    const early = await api('GET', `/api/quiz/ai/matches/${game.matchId}/summary`, { token: player.token });
    expect(early.status).toBe(409);

    await sleep(4000); // the intro
    for (const q of game.questions) {
      const res = await api('POST', `/api/quiz/lobby/match/${game.matchId}/answer`, {
        token: player.token,
        body: { questionId: q.id, answerId: 'a', clientTimestamp: Date.now() },
      });
      expect(res.status).toBe(200);
      await sleep(1500);
    }

    // The AI finishes its side at its own pace.
    let match;
    for (let i = 0; i < 120; i++) {
      match = (await query('SELECT status, winner_id FROM quiz_matches WHERE id = $1', [game.matchId])).rows[0];
      if (match.status !== 'active') break;
      await sleep(1000);
    }
    expect(match.status).toBe('completed');

    const answers = (await query('SELECT user_id, question_id FROM quiz_match_answers WHERE match_id = $1', [game.matchId])).rows;
    const byUser = answers.reduce((m, a) => m.set(a.user_id, (m.get(a.user_id) || 0) + 1), new Map());
    expect(byUser.get(player.id)).toBe(10);
    expect([...byUser.values()].every((n) => n === 10)).toBe(true); // the AI answered each question once

    const bot = (await query('SELECT status, end_reason FROM quiz_bot_matches WHERE match_id = $1', [game.matchId])).rows[0];
    expect(bot).toMatchObject({ status: 'ended', end_reason: 'completed' });

    // Free practice: no money moved and the record is untouched.
    const statsAfter = (await query('SELECT lobby_stats FROM user_quiz_stats WHERE user_id = $1', [player.id])).rows[0] || null;
    expect(statsAfter).toEqual(statsBefore);
    const ledgerAfter = await ledgerCount(player.id);
    expect(ledgerAfter).toBe(ledgerBefore);

    // Side by side results, for the player only.
    const summary = await api('GET', `/api/quiz/ai/matches/${game.matchId}/summary`, { token: player.token });
    expect(summary.status).toBe(200);
    expect(summary.body.data.questions).toHaveLength(10);
    expect(summary.body.data.questions[0]).toHaveProperty('correctAnswer');
    expect(summary.body.data.questions.every((q) => q.you.correct === (q.correctAnswer === 'a'))).toBe(true);
    const stranger = await makeUser();
    const peek = await api('GET', `/api/quiz/ai/matches/${game.matchId}/summary`, { token: stranger.token });
    expect(peek.status).toBe(404);
  });
});

describe('a game played in turns', () => {
  test('the player goes first, the AI answers each question after them, and both real times are kept', async () => {
    const start = await api('POST', '/api/quiz/ai/matches', { token: player.token, body: { opponent: 'leo', categoryId: category.id, turns: true } });
    expect(start.status).toBe(201);
    const game = start.body.data;
    expect(game.turns.revealMs).toBeGreaterThan(0);
    const botId = game.opponent.userId;
    const aiAnswers = async () => (await query(
      'SELECT question_id, server_timestamp FROM quiz_match_answers WHERE match_id = $1 AND user_id = $2 ORDER BY server_timestamp', [game.matchId, botId])).rows;
    const sides = async () => (await query('SELECT participants FROM quiz_matches WHERE id = $1', [game.matchId])).rows[0].participants;

    await sleep(5000); // the intro
    for (const [i, q] of game.questions.slice(0, 3).entries()) {
      await sleep(1200);
      expect(await aiAnswers()).toHaveLength(i); // it waits for the player
      const res = await api('POST', `/api/quiz/lobby/match/${game.matchId}/answer`, {
        token: player.token, body: { questionId: q.id, answerId: 'a', clientTimestamp: Date.now(), answerSeconds: 0 },
      });
      const answeredAt = Date.now();
      expect(res.status).toBe(200);
      expect(res.body.correct).toBe(true);
      expect(res.body.opponentAnswer).toBeUndefined(); // the AI hasn't played yet
      if (i > 0) expect(res.body.answerSeconds).toBeGreaterThan(1); // claiming 0 doesn't work
      let mine;
      for (let n = 0; n < 60; n++) {
        mine = await aiAnswers();
        if (mine.length > i) break;
        await sleep(250);
      }
      expect(mine[i].question_id).toBe(q.id);
      const ai = (await sides()).find((p) => p.userId === botId);
      expect(Math.abs(ai.answerTimes[i] - (Number(mine[i].server_timestamp) - answeredAt) / 1000)).toBeLessThan(1);
      await sleep(Math.max(0, Number(mine[i].server_timestamp) + game.turns.revealMs - Date.now()));
    }
    const left = await api('POST', `/api/quiz/lobby/match/${game.matchId}/forfeit`, { token: player.token });
    expect(left.status).toBe(200);
  });
});

describe('starting again', () => {
  test('a new AI game closes the one the player left behind', async () => {
    const first = await api('POST', '/api/quiz/ai/matches', { token: player.token, body: { opponent: 'kemi', categoryId: category.id, turns: true } });
    expect(first.status).toBe(201);
    const second = await api('POST', '/api/quiz/ai/matches', { token: player.token, body: { opponent: 'zara', categoryId: category.id, turns: true } });
    expect(second.status).toBe(201);
    const old = (await query('SELECT status, winner_id FROM quiz_matches WHERE id = $1', [first.body.data.matchId])).rows[0];
    expect(old.status).toBe('completed');
    expect(Number(old.winner_id)).toBe(first.body.data.opponent.userId); // they walked away from it
    for (let i = 0; i < 20; i++) {
      const bot = (await query('SELECT status FROM quiz_bot_matches WHERE match_id = $1', [first.body.data.matchId])).rows[0];
      if (bot.status === 'ended') break;
      await sleep(500);
    }
    expect((await query('SELECT status FROM quiz_bot_matches WHERE match_id = $1', [first.body.data.matchId])).rows[0].status).toBe('ended');
    const now = (await query('SELECT status FROM quiz_matches WHERE id = $1', [second.body.data.matchId])).rows[0];
    expect(now.status).toBe('active');
    await api('POST', `/api/quiz/lobby/match/${second.body.data.matchId}/forfeit`, { token: player.token });
  });

  test('a challenge with a person still comes first', async () => {
    const { rows: [pending] } = await query(
      `INSERT INTO quiz_matches (id, match_type, category_id, participants, questions, question_start_times, status, escrow_amount, challenger_id, expires_at, created_at, updated_at)
       VALUES (gen_random_uuid(), 'lobby', $1, $2, '[]', '{}', 'pending', 0, $3, NOW() + interval '1 minute', NOW(), NOW()) RETURNING id`,
      [category.id, JSON.stringify([{ userId: player.id, wagerAmount: 0, status: 'active', score: 0, answers: [] }]), player.id]
    );
    const start = await api('POST', '/api/quiz/ai/matches', { token: player.token, body: { opponent: 'zara', categoryId: category.id } });
    expect(start.status).toBe(409);
    expect(start.body.code).toBe('IN_MATCH');
    expect((await query('SELECT status FROM quiz_matches WHERE id = $1', [pending.id])).rows[0].status).toBe('pending');
    await query("UPDATE quiz_matches SET status = 'cancelled' WHERE id = $1", [pending.id]);
  });
});

describe('a person-vs-person game', () => {
  // Both get everything right and both are paid the speed bonus, so the score is level.
  const play = async (fast, slow, matchType = 'lobby') => {
    const ids = questionIds.slice(0, 2);
    const side = (u) => ({ userId: u.id, wagerAmount: 0, status: 'active', score: 0, completionTime: null, answers: [] });
    const { rows: [match] } = await query(
      `INSERT INTO quiz_matches (id, match_type, category_id, participants, questions, question_start_times, status, escrow_amount, started_at, challenger_id, opponent_id, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, '{}', 'active', 0, NOW() - INTERVAL '5 seconds', $5, $6, NOW(), NOW()) RETURNING id`,
      [matchType, category.id, JSON.stringify([side(slow), side(fast)]), JSON.stringify(ids), slow.id, fast.id]);
    const answer = async (u, i, answerSeconds) => {
      const res = await api('POST', `/api/quiz/lobby/match/${match.id}/answer`, { token: u.token, body: { questionId: ids[i], answerId: 'a', clientTimestamp: Date.now(), answerSeconds } });
      expect(res.status).toBe(200);
      return res.body;
    };
    const first = await answer(slow, 0, 0.5);
    expect(first.opponentAnswer).toBeUndefined(); // nothing given away
    const second = await answer(fast, 0, 0.5);
    if (matchType === 'lobby') expect(second.opponentAnswer).toMatchObject({ answer: 'a', correct: true });
    await sleep(2500);
    await answer(fast, 1, 0.5);
    await sleep(1500);
    await answer(slow, 1, 0); // says it was instant
    let row;
    for (let i = 0; i < 40; i++) {
      row = (await query('SELECT status, winner_id, participants FROM quiz_matches WHERE id = $1', [match.id])).rows[0];
      if (row.status === 'completed') break;
      await sleep(250);
    }
    expect(row.status).toBe('completed');
    return row;
  };

  test('a slow page does not cost the speed points; a slow answer does', async () => {
    const [quick, slow] = [await makeUser(), await makeUser()];
    const ids = questionIds.slice(0, 2); // both easy: 5 points, 8 with speed
    const side = (u) => ({ userId: u.id, wagerAmount: 0, status: 'active', score: 0, completionTime: null, answers: [] });
    const { rows: [match] } = await query(
      `INSERT INTO quiz_matches (id, match_type, category_id, participants, questions, question_start_times, status, escrow_amount, started_at, challenger_id, opponent_id, created_at, updated_at)
       VALUES (gen_random_uuid(), 'lobby', $1, $2, $3, '{}', 'active', 0, NOW() - ($6 || ' seconds')::interval, $4, $5, NOW(), NOW()) RETURNING id`,
      [category.id, JSON.stringify([side(quick), side(slow)]), JSON.stringify(ids), quick.id, slow.id, '9.5']);
    const first = (u, answerSeconds) => api('POST', `/api/quiz/lobby/match/${match.id}/answer`, {
      token: u.token, body: { questionId: ids[0], answerId: 'a', clientTimestamp: Date.now() - Math.floor(answerSeconds) * 1000, answerSeconds } });
    const a = await first(quick, 2); // the page took 7.5 seconds to show, the answer 2
    expect(a.body.pointsEarned).toBe(8);
    const b = await first(slow, 7);
    expect(b.body.pointsEarned).toBe(5);

    // Question 2 goes by the same rule: 1 second earns them, 7 does not.
    const second = (u, answerSeconds) => api('POST', `/api/quiz/lobby/match/${match.id}/answer`, {
      token: u.token, body: { questionId: ids[1], answerId: 'a', clientTimestamp: Date.now() - answerSeconds * 1000, answerSeconds } });
    expect((await second(quick, 1)).body.pointsEarned).toBe(8);
    expect((await second(slow, 7)).body.pointsEarned).toBe(5);
  });

  test('a level score goes to whoever answered faster, and a faked time changes nothing', async () => {
    const [fast, slow] = [await makeUser(), await makeUser()];
    const row = await play(fast, slow);
    const [s, f] = row.participants;
    expect(s.score).toBe(f.score);
    const total = (p) => p.answerTimes.reduce((a, b) => a + b, 0);
    expect(total(f)).toBeLessThan(total(s));
    expect(row.winner_id).toBe(fast.id);
  });
});

describe('saved AI answers', () => {
  const lane = 'test:model';

  test('saves, finds, and asks again only when a question is edited', async () => {
    const [q1, q2] = questionIds.slice(10);
    let saved = await store.lookup([q1, q2]);
    expect(saved.get(q1)).toMatchObject({ answer: null });
    expect(saved.get(q1).hash).toMatch(/^[0-9a-f]{32}$/);

    const pendingBefore = (await store.pending(5000)).map((p) => p.id);
    expect(pendingBefore).toEqual(expect.arrayContaining([q1, q2]));

    // q1 answered (and differently from our key, confidently); q2 skipped by the AI.
    await store.save([{ id: q1, hash: saved.get(q1).hash }, { id: q2, hash: saved.get(q2).hash }], {
      lane,
      answers: new Map([[0, { answer: 'c', confidence: 0.95 }]]),
    });
    saved = await store.lookup([q1, q2]);
    expect(saved.get(q1)).toMatchObject({ answer: 'c', resting: false });
    expect(saved.get(q1).confidence).toBeCloseTo(0.95);
    expect(saved.get(q2)).toMatchObject({ answer: null, resting: true });

    let pending = (await store.pending(5000)).map((p) => p.id);
    expect(pending).not.toContain(q1);
    expect(pending).not.toContain(q2); // resting before a retry

    // A confident different answer is flagged for staff.
    const flagged = await store.toCheck(200);
    expect(flagged.find((f) => f.id === q1)).toMatchObject({ ourAnswer: 'a', aiAnswer: 'c' });

    // Being played (usage bump) doesn't make it look edited.
    await query('UPDATE quiz_questions SET usage_count = usage_count + 1, updated_at = NOW() + INTERVAL \'1 second\' WHERE id = $1', [q1]);
    expect((await store.lookup([q1])).get(q1).answer).toBe('c');
    pending = (await store.pending(5000)).map((p) => p.id);
    expect(pending).not.toContain(q1);
    await store.markUnchanged();

    // Editing the text does: the old answer no longer counts and it is asked again.
    await query('UPDATE quiz_questions SET question_text = question_text || \' (edited)\', updated_at = NOW() + INTERVAL \'2 seconds\' WHERE id = $1', [q1]);
    expect((await store.lookup([q1])).get(q1).answer).toBeNull();
    pending = (await store.pending(5000)).map((p) => p.id);
    expect(pending).toContain(q1);
    expect((await store.toCheck(200)).find((f) => f.id === q1)).toBeUndefined();

    const stats = await store.bankStats();
    expect(stats.active).toBeGreaterThanOrEqual(12);
  });

  test('staff can see AI player health; players cannot', async () => {
    const res = await api('GET', '/api/quiz/ai/admin/health', { token: staff.token });
    expect(res.status).toBe(200);
    const h = res.body.data;
    expect(h.enabled).toBe(true);
    expect(h.realAi).toBe(false);
    expect(h.services.length).toBeGreaterThan(0);
    expect(h.services.every((s) => s.state === 'no_key')).toBe(true);
    expect(JSON.stringify(h)).not.toMatch(/api[_-]?key|token/i);
    expect(h.games.last7Days.find((g) => g.key === 'kemi').games).toBeGreaterThanOrEqual(1);
    expect(h.bank.activeQuestions).toBeGreaterThanOrEqual(12);

    const toCheck = await api('GET', '/api/quiz/ai/admin/to-check', { token: staff.token });
    expect(toCheck.status).toBe(200);

    const denied = await api('GET', '/api/quiz/ai/admin/health', { token: player.token });
    expect(denied.status).toBe(403);
  });
});
