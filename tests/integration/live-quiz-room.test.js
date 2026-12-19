/**
 * The quiz room, end to end against the real server and database, with
 * GetStream replaced by the local fake (helpers/fakeGateways.js): joining and
 * roles, going live, the round engine (push, hands, pick, answer, skip, pause),
 * deadlines resolved from the database, co-hosts, moderation, gifts, and the
 * room sweep (host away, no-show, time limit).
 *
 * The checks the spec asks for by name:
 *   - the answer never appears before the reveal (state and every event)
 *   - only the picked contestant can answer, and simultaneous answers produce one result
 *   - timeouts resolve from the database even when no in-process timer fires
 */
const { RUN, api, query, makeUser, makeStaff, getSuperAdmin, balance, ledger, closeDb } = require('./helpers/client');
const { startFakeGateways, stopFakeGateways, resetFakeGateways, streamEvents, calls, behaviour } = require('./helpers/fakeGateways');

const BASE = '/api/live-quiz';
let host;
let reviewer;
let config;

beforeAll(async () => {
  await startFakeGateways();
  host = await makeStaff(['audit.view'], { firstname: 'RoomHost' });
  reviewer = await makeStaff(['livequiz.view', 'livequiz.review']);
  config = (await api('GET', `${BASE}/config`, { token: host.token })).body.data;
});
afterAll(async () => {
  await stopFakeGateways();
  await closeDb();
});
beforeEach(resetFakeGateways);

const as = (person) => ({
  get: (path) => api('GET', BASE + path, { token: person.token }),
  post: (path, body) => api('POST', BASE + path, { token: person.token, body: body ?? {} }),
});
const room = (person, id) => ({
  join: () => as(person).post(`/room/${id}/join`),
  state: () => as(person).get(`/room/${id}/state`),
  act: (action, body) => as(person).post(`/room/${id}/${action}`, body),
});

const player = (name = 'Player') => makeStaff(['audit.view'], { firstname: name });
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function eventually(check, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(500);
  }
  return check();
}

/**
 * An approved quiz starting in 10 minutes (inside the go-live window).
 * Questions alternate the right option (0, 1, 0, ...) so a test can't pass by luck.
 */
const quizBody = (count) => ({
  title: `Room night ${RUN}`,
  description: 'Live!',
  currency: 'USD',
  startsAt: inHours(config.limits.noticeHours + 48),
  questions: Array.from({ length: count }, (_, i) => ({
    text: `Room question ${i + 1} ${RUN}?`,
    options: ['Alpha', 'Beta', 'Gamma'],
    correctIndex: i % 2,
    difficulty: i % 3 === 0 ? 'hard' : 'easy',
  })),
  rewards: {},
});

async function openQuiz({ questions = 4, seconds = 60, answerSeconds = 5 } = {}) {
  const count = Math.max(questions, config.limits.questionsMin);
  const created = await as(host).post('/classes', quizBody(count));
  expect(created.status).toBe(201);
  expect((await as(host).post(`/classes/${created.body.data.id}/submit`)).status).toBe(200);
  const approved = await as(reviewer).post(`/admin/classes/${created.body.data.id}/approve`);
  expect(approved.body.data.status).toBe('open');
  const id = approved.body.data.id;
  await query("UPDATE live_quiz_episodes SET starts_at = NOW() + INTERVAL '10 minutes', answer_seconds = $2 WHERE id = $1", [id, answerSeconds]);
  await query('UPDATE live_quiz_episode_questions SET seconds = $2 WHERE episode_id = $1', [id, seconds]);
  return { id, count, correct: (n) => (n - 1) % 2 };
}

async function registered(id, name) {
  const person = await player(name);
  expect((await as(person).post(`/classes/${id}/register`)).status).toBe(200);
  const joined = await room(person, id).join();
  expect(joined.status).toBe(200);
  return { ...person, seat: joined.body.data.seat };
}

async function liveQuiz(options) {
  const q = await openQuiz(options);
  const a = await registered(q.id, 'Ada');
  const b = await registered(q.id, 'Bola');
  const live = await room(host, q.id).act('go-live');
  expect(live.status).toBe(200);
  return { ...q, a, b };
}

const hand = (person, id, up = true) => room(person, id).act('hand', { up, seat: person.seat });
const answer = (person, id, roundId, option) => room(person, id).act('answer', { roundId, option, seat: person.seat });
const eventsOf = (id) => streamEvents().filter((e) => e.episodeId === id);
const streamCalls = (pattern) => calls.filter((c) => c.gateway === 'getstream' && pattern.test(c.path));

describe('joining the room', () => {
  test('roles, seats, and video only once the call is open', async () => {
    const q = await openQuiz();
    const viewer = await player('Viewer');
    const contestant = await player('Contestant');
    await as(contestant).post(`/classes/${q.id}/register`);

    const hostJoin = await room(host, q.id).join();
    expect(hostJoin.status).toBe(200);
    expect(hostJoin.body.data).toMatchObject({ role: 'host', video: { callId: `lq-${q.id}`, callType: 'default', userId: String(host.id) } });
    expect(hostJoin.body.data.video.token).toEqual(expect.any(String));
    expect(hostJoin.body.data.state.runSheet.next).toMatchObject({ correctIndex: 0 });

    const v = await room(viewer, q.id).join();
    expect(v.body.data.role).toBe('viewer');
    expect(v.body.data.seat).toBeUndefined();
    expect(v.body.data.state).not.toHaveProperty('runSheet');

    const c = await room(contestant, q.id).join();
    expect(c.body.data).toMatchObject({ role: 'contestant', seat: expect.any(String), state: { status: 'open', contestants: 1 } });
    expect(JSON.stringify(c.body.data.state)).not.toMatch(/Room question|correctIndex/);

    // Far from the start: the room shows the lobby without a call.
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() + INTERVAL '5 hours', call_id = NULL WHERE id = $1", [q.id]);
    const early = await room(viewer, q.id).join();
    expect(early.body.data.video).toBeNull();
  });

  test('people who can’t see quiz classes, drafts, and missing quizzes are turned away', async () => {
    const q = await openQuiz();
    if (!config.enabled) {
      const outsider = await makeUser();
      expect((await room(outsider, q.id).join()).status).toBe(404);
    }
    const draft = (await as(host).post('/classes', quizBody(config.limits.questionsMin))).body.data;
    expect((await room(await player(), draft.id).join()).status).toBe(404);
    expect((await room(await player(), '00000000-0000-0000-0000-000000000000').join()).status).toBe(404);
  });
});

describe('going live', () => {
  test('only the host, only inside the window, with a warning when nobody registered', async () => {
    const q = await openQuiz();
    const someone = await player();
    expect((await room(someone, q.id).act('go-live')).status).toBe(403);

    await query("UPDATE live_quiz_episodes SET starts_at = NOW() + INTERVAL '3 hours' WHERE id = $1", [q.id]);
    expect((await room(host, q.id).act('go-live')).status).toBe(409);
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() + INTERVAL '10 minutes' WHERE id = $1", [q.id]);

    const live = await room(host, q.id).act('go-live');
    expect(live.status).toBe(200);
    expect(live.body.data).toMatchObject({ role: 'host', warning: expect.stringMatching(/Nobody has registered/), state: { status: 'live' } });
    expect((await room(host, q.id).act('go-live')).status).toBe(200); // again: no-op
    expect(eventsOf(q.id).map((e) => e.type)).toContain('live');
    expect(eventsOf(q.id).every((e) => e.callId === `lq-${q.id}` && e.kind === 'hallos.quiz' && e.serverTime)).toBe(true);

    const [row] = (await query("SELECT action FROM live_quiz_activity WHERE episode_id = $1 AND action = 'went_live'", [q.id])).rows;
    expect(row).toBeTruthy();
  });
});

describe('a question, start to finish', () => {
  test('push, hands, a wrong answer, a right one; the answer never shows early', async () => {
    const q = await liveQuiz();
    const viewer = await player('Watcher');
    await room(viewer, q.id).join();

    // Only the host (or a co-host) runs the game.
    expect((await room(q.a, q.id).act('push')).status).toBe(403);
    const pushed = await room(host, q.id).act('push');
    expect(pushed.status).toBe(200);
    const roundId = pushed.body.data.round;
    expect((await room(host, q.id).act('push')).status).toBe(409); // one question at a time

    const seen = (await room(q.a, q.id).state()).body.data;
    expect(seen.round).toMatchObject({ id: roundId, number: 1, status: 'open', text: expect.stringContaining('Room question 1'), points: expect.any(Number) });
    expect(seen.round).not.toHaveProperty('correctIndex');
    expect(seen).not.toHaveProperty('runSheet');
    expect((await room(host, q.id).state()).body.data.runSheet.current.correctIndex).toBe(q.correct(1));

    // Viewers can't raise a hand; contestants can, and a double tap changes nothing.
    expect((await room(viewer, q.id).act('hand', { up: true })).status).toBe(409);
    expect((await hand(q.a, q.id)).body.data.hand).toBe('up');
    expect((await hand(q.a, q.id)).body.data.hand).toBe('up');
    await hand(q.b, q.id);
    const hands = (await room(host, q.id).state()).body.data.hands;
    expect(hands.total).toBe(2);
    expect(hands.queue.map((h) => h.userId)).toEqual([q.a.id, q.b.id]);

    // Nobody answers before being picked.
    expect((await answer(q.a, q.id, roundId, 0)).status).toBe(409);

    // Pick Ada; a second tap on her name changes nothing.
    expect((await room(host, q.id).act('pick', { userId: q.a.id })).status).toBe(200);
    expect((await room(host, q.id).act('pick', { userId: q.a.id })).status).toBe(200);
    expect((await room(host, q.id).act('pick', { userId: q.b.id })).status).toBe(409);
    expect((await answer(q.b, q.id, roundId, q.correct(1))).status).toBe(409); // only the picked contestant

    const wrong = await answer(q.a, q.id, roundId, (q.correct(1) + 1) % 3);
    expect(wrong.status).toBe(200);
    expect(wrong.body.data).toEqual({ correct: false, points: 0 }); // no peek at the answer
    expect((await answer(q.a, q.id, roundId, q.correct(1))).body.data).toEqual({ correct: false, points: 0 }); // retry: same result
    expect((await hand(q.a, q.id)).status).toBe(409); // had her turn

    const reopened = (await room(viewer, q.id).state()).body.data.round;
    expect(reopened).toMatchObject({ status: 'open', answererId: null });
    expect(reopened).not.toHaveProperty('correctIndex');

    expect((await room(host, q.id).act('pick', { userId: q.b.id })).status).toBe(200);
    const right = await answer(q.b, q.id, roundId, q.correct(1));
    expect(right.body.data).toMatchObject({ correct: true, correctIndex: q.correct(1) });
    expect(right.body.data.points).toBeGreaterThan(0);

    const after = (await room(viewer, q.id).state()).body.data;
    expect(after.round).toMatchObject({ status: 'won', winnerId: q.b.id, correctIndex: q.correct(1) });
    expect(after.leaderboard.people[0]).toMatchObject({ userId: q.b.id, rank: 1, correct: 1, answered: 1 });

    const board = (await as(q.a).get(`/room/${q.id}/leaderboard`)).body.data;
    expect(board.me).toMatchObject({ userId: q.a.id, rank: 2, answered: 1, correct: 0, points: 0 });

    // Every event before the reveal is free of the answer; the reveal carries it.
    // Hands updates are batched for a moment, so they can land after the reveal.
    await eventually(() => ['leaderboard', 'hands'].every((t) => eventsOf(q.id).some((e) => e.type === t)), 10_000);
    const events = eventsOf(q.id);
    const won = events.findIndex((e) => e.type === 'round_won');
    expect(won).toBeGreaterThan(-1);
    for (const e of events.slice(0, won)) expect(JSON.stringify(e)).not.toMatch(/correctIndex/);
    expect(events[won]).toMatchObject({ roundId, correctIndex: q.correct(1), winner: { userId: q.b.id } });
    const types = events.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['round_opened', 'hands', 'answering', 'answer_wrong', 'round_won', 'leaderboard']));
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(seqs.length);

    // Scores were written with the answers.
    const { rows } = await query('SELECT user_id, answered, correct, points FROM live_quiz_scores WHERE episode_id = $1 ORDER BY user_id', [q.id]);
    expect(rows.map((r) => [r.user_id, r.answered, r.correct, r.points > 0])).toEqual(
      [
        [q.a.id, 1, 0, false],
        [q.b.id, 1, 1, true],
      ].sort((x, y) => x[0] - y[0])
    );
  });

  test('simultaneous answers produce one result', async () => {
    const q = await liveQuiz();
    const roundId = (await room(host, q.id).act('push')).body.data.round;
    await hand(q.a, q.id);
    await room(host, q.id).act('pick', { userId: q.a.id });
    const results = await Promise.all([
      answer(q.a, q.id, roundId, q.correct(1)),
      answer(q.a, q.id, roundId, q.correct(1)),
      answer(q.a, q.id, roundId, (q.correct(1) + 1) % 3),
      answer(q.b, q.id, roundId, q.correct(1)),
    ]);
    expect(results[3].status).toBe(409);
    const ok = results.slice(0, 3).filter((r) => r.status === 200).map((r) => r.body.data.correct);
    expect(new Set(ok).size).toBe(1); // every answer of hers got the same, single result
    const { rows } = await query('SELECT COUNT(*)::int AS n FROM live_quiz_attempts WHERE round_id = $1', [roundId]);
    expect(rows[0].n).toBe(1);
    const [score] = (await query('SELECT answered FROM live_quiz_scores WHERE episode_id = $1 AND user_id = $2', [q.id, q.a.id])).rows;
    expect(score.answered).toBe(1);
  });
});

describe('deadlines', () => {
  test('the picked contestant’s timer runs out: no answer, and the question carries on', async () => {
    const q = await liveQuiz({ answerSeconds: 3 });
    const roundId = (await room(host, q.id).act('push')).body.data.round;
    await hand(q.a, q.id);
    await room(host, q.id).act('pick', { userId: q.a.id });
    const resolved = await eventually(async () => (await room(q.b, q.id).state()).body.data.round.status === 'open', 15_000);
    expect(resolved).toBe(true);
    const [attempt] = (await query('SELECT option_index, correct FROM live_quiz_attempts WHERE round_id = $1 AND user_id = $2', [roundId, q.a.id])).rows;
    expect(attempt).toEqual({ option_index: null, correct: false });
    expect((await answer(q.a, q.id, roundId, 0)).status).toBe(409);
    expect(eventsOf(q.id).find((e) => e.type === 'answer_wrong')).toMatchObject({ userId: q.a.id, timedOut: true });
  });

  test('a deadline in the database resolves even with no timer for it (as after a restart)', async () => {
    const q = await liveQuiz({ seconds: 600 });
    const roundId = (await room(host, q.id).act('push')).body.data.round;
    // The in-process timer waits ten minutes; only the database sweep can close this now.
    await query("UPDATE live_quiz_rounds SET deadline_at = NOW() - INTERVAL '1 second' WHERE id = $1", [roundId]);
    const closed = await eventually(async () => (await room(q.a, q.id).state()).body.data.round.status === 'timed_out', 15_000);
    expect(closed).toBe(true);
    expect((await room(q.a, q.id).state()).body.data.round.correctIndex).toBe(q.correct(1));
    expect(eventsOf(q.id).find((e) => e.type === 'round_timed_out')).toMatchObject({ roundId, correctIndex: q.correct(1) });
    expect((await hand(q.a, q.id)).status).toBe(409); // too late for hands
  });

  test('pause freezes the countdown and resume moves it on', async () => {
    const q = await liveQuiz({ seconds: 60 });
    const roundId = (await room(host, q.id).act('push')).body.data.round;
    const before = (await query('SELECT deadline_at FROM live_quiz_rounds WHERE id = $1', [roundId])).rows[0].deadline_at;
    expect((await room(q.a, q.id).act('pause')).status).toBe(403);
    expect((await room(host, q.id).act('pause')).status).toBe(200);
    expect((await room(q.a, q.id).state()).body.data.paused).toMatchObject({ reason: 'host' });
    expect((await hand(q.a, q.id)).status).toBe(409);
    await sleep(1500);
    expect((await room(host, q.id).act('resume')).status).toBe(200);
    const afterDeadline = (await query('SELECT deadline_at FROM live_quiz_rounds WHERE id = $1', [roundId])).rows[0].deadline_at;
    expect(new Date(afterDeadline).getTime() - new Date(before).getTime()).toBeGreaterThanOrEqual(1400);
    expect((await room(q.a, q.id).state()).body.data.paused).toBeNull();
  });
});

describe('skip, run out of questions, and end', () => {
  test('skip reveals the answer; co-hosts end only at the last question; results follow', async () => {
    const q = await liveQuiz({ questions: 1 });
    const helper = await player('Helper');
    await room(helper, q.id).join();
    expect((await room(host, q.id).act('cohosts', { userId: helper.id, on: true })).status).toBe(200);

    for (let n = 1; n <= q.count; n += 1) {
      const pushed = await room(n % 2 ? helper : host, q.id).act('push'); // a co-host can run it too
      expect(pushed.status).toBe(200);
      if (n === 1) expect((await room(helper, q.id).act('end')).status).toBe(403);
      const skipped = await room(host, q.id).act('skip');
      expect(skipped.body.data.status).toBe('skipped');
    }
    expect(eventsOf(q.id).filter((e) => e.type === 'round_skipped').every((e) => Number.isInteger(e.correctIndex))).toBe(true);
    const out = await room(host, q.id).act('push');
    expect(out.status).toBe(409);
    expect(out.body.message).toMatch(/Every question/);

    expect((await room(q.a, q.id).act('end')).status).toBe(403);
    expect((await as(q.a).get(`/room/${q.id}/results`)).status).toBe(409);
    expect((await room(helper, q.id).act('end')).status).toBe(200);
    expect((await room(host, q.id).act('end')).body.data.status).toBe('ended'); // again: fine

    const results = await as(q.a).get(`/room/${q.id}/results`);
    expect(results.status).toBe(200);
    expect(results.body.data).toMatchObject({ status: 'ended', endReason: 'cohost', played: q.count, total: q.count });
    expect(results.body.data.podium.length).toBeLessThanOrEqual(3);
    expect(eventsOf(q.id).map((e) => e.type)).toContain('ended');
    // An ended room can still be opened for the results, without video.
    expect((await room(q.a, q.id).join()).body.data.video).toBeNull();
  });
});

describe('co-hosts and two devices', () => {
  test('a contestant made co-host can’t play; the newest device plays', async () => {
    const q = await liveQuiz();
    const roundId = (await room(host, q.id).act('push')).body.data.round;
    await hand(q.a, q.id);
    expect((await room(q.b, q.id).act('cohosts', { userId: q.a.id, on: true })).status).toBe(403);
    expect((await room(host, q.id).act('cohosts', { userId: q.a.id, on: true })).status).toBe(200);
    expect((await room(host, q.id).state()).body.data.hands.total).toBe(0); // her hand came down
    expect((await hand(q.a, q.id)).status).toBe(409);
    expect((await room(q.a, q.id).state()).body.data.me.role).toBe('cohost');
    await room(host, q.id).act('cohosts', { userId: q.a.id, on: false });

    // Bola opens a second device: the first one is now watching.
    const second = (await room(q.b, q.id).join()).body.data;
    const old = await hand(q.b, q.id);
    expect(old.status).toBe(409);
    expect(old.body.details).toEqual({ code: 'other_device' });
    expect((await room(q.b, q.id).act('hand', { up: true, seat: second.seat })).status).toBe(200);
    expect(eventsOf(q.id).find((e) => e.type === 'seat')).toMatchObject({ userId: q.b.id, seatId: second.seatId });
    expect(roundId).toBeTruthy();
  });
});

describe('moderation', () => {
  test('mute chat, slow mode, remove a viewer (never a contestant)', async () => {
    const q = await liveQuiz();
    const loud = await player('Loud');
    await room(loud, q.id).join();
    expect((await room(loud, q.id).act('moderate', { action: 'slow_mode', seconds: 10 })).status).toBe(403);

    expect((await room(host, q.id).act('moderate', { action: 'mute_chat', userId: loud.id })).status).toBe(200);
    expect((await room(loud, q.id).state()).body.data.chat.muted).toBe(true);
    expect((await room(host, q.id).state()).body.data.chat.mutedUserIds).toContain(loud.id);

    expect((await room(host, q.id).act('moderate', { action: 'slow_mode', seconds: 10 })).body.data.slowModeSeconds).toBe(10);
    expect((await room(loud, q.id).state()).body.data.chat.slowModeSeconds).toBe(10);
    expect((await room(host, q.id).act('moderate', { action: 'mute_all' })).status).toBe(200);

    expect((await room(host, q.id).act('moderate', { action: 'remove', userId: q.a.id })).status).toBe(409);
    expect((await room(host, q.id).act('moderate', { action: 'remove', userId: host.id })).status).toBe(403);
    expect((await room(host, q.id).act('moderate', { action: 'remove', userId: loud.id })).status).toBe(200);
    expect((await room(loud, q.id).join()).status).toBe(403);
    const types = eventsOf(q.id).filter((e) => e.type === 'moderation').map((e) => e.action);
    expect(types).toEqual(expect.arrayContaining(['mute_chat', 'slow_mode', 'mute_all', 'remove']));
  });
});

describe('gifts', () => {
  async function setBalance(user, amount, currency) {
    await query(
      `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, 0, NOW(), NOW())
       ON CONFLICT (user_id, currency) DO UPDATE SET balance_available = EXCLUDED.balance_available`,
      [user.id, currency, Math.round(amount * 100)]
    );
  }

  test('paid from the wallet, the host gets their share at once, a retry charges nothing', async () => {
    const q = await liveQuiz();
    const fan = await player('Fan');
    await setBalance(fan, 10, 'USD');
    const hostBefore = await balance(host.id, 'USD');

    const catalogue = (await as(fan).get(`/room/${q.id}/gifts`)).body.data;
    const rocket = catalogue.gifts.find((g) => g.code === 'rocket');
    expect(rocket).toMatchObject({ points: 1, prices: { USD: config.pointValue.USD } });
    expect(catalogue.canGift).toBe(true);

    const key = `gift-${RUN}-1`;
    const sent = await as(fan).post(`/room/${q.id}/gifts`, { code: 'rocket', idempotencyKey: key });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ replay: false, gift: { code: 'rocket', currency: 'USD', amount: rocket.prices.USD } });
    const again = await as(fan).post(`/room/${q.id}/gifts`, { code: 'rocket', idempotencyKey: key });
    expect(again.body.data.replay).toBe(true);

    expect(await balance(fan.id, 'USD')).toBeCloseTo(10 - rocket.prices.USD, 2);
    const share = Math.floor(rocket.prices.USD * 100 * 0.8) / 100;
    expect(await balance(host.id, 'USD')).toBeCloseTo(hostBefore + share, 2);
    const giftId = sent.body.data.gift.id;
    expect((await ledger(fan.id, 'USD')).some((l) => l.reference === `LQGIFT-${giftId}`)).toBe(true);
    expect((await ledger(host.id, 'USD')).some((l) => l.reference === `LQGIFTH-${giftId}`)).toBe(true);
    expect(eventsOf(q.id).find((e) => e.type === 'gift')).toMatchObject({ code: 'rocket', from: { id: fan.id } });

    const { rows } = await query('SELECT host_share_minor, amount_minor FROM live_quiz_gifts WHERE episode_id = $1', [q.id]);
    expect(rows).toHaveLength(1);
  });

  test('not enough money, the host gifting themselves, and gifts before live', async () => {
    const q = await openQuiz();
    const poor = await player('Poor');
    await setBalance(poor, 0, 'USD');
    await setBalance(poor, 0, 'NGN');
    expect((await as(poor).post(`/room/${q.id}/gifts`, { code: 'spark', idempotencyKey: `g-${RUN}-early` })).status).toBe(409);
    await room(host, q.id).act('go-live');
    const short = await as(poor).post(`/room/${q.id}/gifts`, { code: 'crown', idempotencyKey: `g-${RUN}-poor` });
    expect(short.status).toBe(402);
    expect(short.body.details.wallets.USD).toMatchObject({ balance: 0 });
    expect((await as(host).post(`/room/${q.id}/gifts`, { code: 'spark', idempotencyKey: `g-${RUN}-self` })).status).toBe(409);
    expect((await as(poor).post(`/room/${q.id}/gifts`, { code: 'nope', idempotencyKey: `g-${RUN}-bad` })).status).toBe(400);
  });

  test('the host gifts a player: paid by the host, the player gets their share, a retry charges nothing', async () => {
    const q = await liveQuiz();
    await setBalance(host, 100, 'USD');
    const playerBefore = await balance(q.a.id, 'USD');

    const catalogue = (await as(host).get(`/room/${q.id}/gifts`)).body.data;
    expect(catalogue).toMatchObject({ canGift: false, canGiftPlayers: true, playerSharePercent: 80, customMinPoints: 1, given: [] });
    const rocket = catalogue.gifts.find((g) => g.code === 'rocket');

    const key = `hostgift-${RUN}-1`;
    const sent = await as(host).post(`/room/${q.id}/gifts`, { code: 'rocket', to: q.a.id, idempotencyKey: key });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ replay: false, gift: { code: 'rocket', currency: 'USD', amount: rocket.prices.USD, to: q.a.id } });
    expect((await as(host).post(`/room/${q.id}/gifts`, { code: 'rocket', to: q.a.id, idempotencyKey: key })).body.data.replay).toBe(true);

    const share = Math.floor(rocket.prices.USD * 100 * 0.8) / 100;
    expect(await balance(host.id, 'USD')).toBeCloseTo(100 - rocket.prices.USD, 2);
    expect(await balance(q.a.id, 'USD')).toBeCloseTo(playerBefore + share, 2);
    const giftId = sent.body.data.gift.id;
    expect((await ledger(host.id, 'USD')).some((l) => l.reference === `LQGIFT-${giftId}`)).toBe(true);
    expect((await ledger(q.a.id, 'USD')).some((l) => l.reference === `LQGIFTP-${giftId}`)).toBe(true);
    await eventually(() => eventsOf(q.id).some((e) => e.type === 'gift'), 5000);
    expect(eventsOf(q.id).find((e) => e.type === 'gift')).toMatchObject({ code: 'rocket', from: { id: host.id }, to: { id: q.a.id } });

    const after = (await as(host).get(`/room/${q.id}/gifts`)).body.data;
    expect(after.given).toEqual([{ userId: q.a.id, count: 1, points: 1 }]);
    // Gifts the host sends never count as gifts the host received.
    expect(after.received).toEqual([]);
  });

  test('the host gifts their own amount, also after the end; only real players, only the host', async () => {
    const q = await liveQuiz();
    await setBalance(host, 500, 'USD');
    const viewer = await player('Watcher');
    await room(viewer, q.id).join();
    const gift = (body, who = host) => as(who).post(`/room/${q.id}/gifts`, { idempotencyKey: `hg-${RUN}-${Math.random().toString(36).slice(2, 10)}`, ...body });

    const own = await gift({ code: 'custom', points: 25, to: q.b.id });
    expect(own.status).toBe(200);
    expect(own.body.data.gift).toMatchObject({ code: 'custom', points: 25, amount: 25 * config.pointValue.USD, to: q.b.id, received: 20 });
    await eventually(() => eventsOf(q.id).some((e) => e.type === 'gift' && e.code === 'custom'), 5000);
    expect(eventsOf(q.id).find((e) => e.type === 'gift' && e.code === 'custom')).toMatchObject({ points: 25, to: { id: q.b.id } });

    for (const points of [0.5, 1.234, 'lots', 1001]) expect((await gift({ code: 'custom', points, to: q.b.id })).status).toBe(400);
    expect((await gift({ code: 'nope', to: q.b.id })).status).toBe(400);
    expect((await gift({ code: 'spark', to: viewer.id })).status).toBe(404); // watching, not playing
    expect((await gift({ code: 'spark', to: host.id })).status).toBe(409);
    expect((await gift({ code: 'spark', to: q.b.id }, q.a)).status).toBe(403); // players can't gift each other
    expect((await gift({ code: 'spark', to: 'x' })).status).toBe(400);

    expect((await room(host, q.id).act('end')).status).toBe(200);
    expect((await gift({ code: 'crown', to: q.a.id })).status).toBe(200);
    // Players see what the host gave them on their results.
    expect((await as(q.a).get(`/room/${q.id}/results`)).body.data.giftsFromHost).toEqual({ count: 1, points: 5, received: 4 });
    expect((await as(q.b).get(`/room/${q.id}/results`)).body.data.giftsFromHost).toEqual({ count: 1, points: 25, received: 20 });
    expect((await as(host).get(`/room/${q.id}/results`)).body.data.giftsFromHost).toBeNull();

    await setBalance(host, 0, 'USD');
    await setBalance(host, 0, 'NGN');
    expect((await gift({ code: 'crown', to: q.a.id })).status).toBe(402);
  });

  test('the host can’t gift players before the quiz is live', async () => {
    const q = await openQuiz();
    const early = await registered(q.id, 'Early');
    await setBalance(host, 10, 'USD');
    expect((await as(host).post(`/room/${q.id}/gifts`, { code: 'spark', to: early.id, idempotencyKey: `hg-${RUN}-early` })).status).toBe(409);
  });
});

describe('the room sweep', () => {
  test('the host drops: "be right back", then their return resumes it', async () => {
    const q = await liveQuiz();
    await query("UPDATE live_quiz_episodes SET host_seen_at = NOW() - INTERVAL '2 minutes' WHERE id = $1", [q.id]);
    const paused = await eventually(async () => (await room(q.a, q.id).state()).body.data.paused?.reason === 'host_away', 30_000);
    expect(paused).toBe(true);
    expect((await room(host, q.id).act('heartbeat')).status).toBe(200);
    expect((await room(q.a, q.id).state()).body.data.paused).toBeNull();
    expect((await room(q.a, q.id).act('heartbeat')).status).toBe(403);
  });

  test('nobody comes back: refunded when under half was played, ended and paid when at least half', async () => {
    const early = await liveQuiz();
    const late = await liveQuiz({ questions: 2 });
    // Play the whole of `late` so at least half is done.
    for (let n = 1; n <= late.count; n += 1) {
      await room(host, late.id).act('push');
      await room(host, late.id).act('skip');
    }
    await query("UPDATE live_quiz_episodes SET host_seen_at = NOW() - INTERVAL '2 hours' WHERE id = ANY($1::uuid[])", [[early.id, late.id]]);
    const done = await eventually(async () => {
      const { rows } = await query('SELECT id, status, end_reason FROM live_quiz_episodes WHERE id = ANY($1::uuid[])', [[early.id, late.id]]);
      return rows.every((r) => ['cancelled', 'ended'].includes(r.status));
    }, 40_000);
    expect(done).toBe(true);
    const { rows } = await query('SELECT id, status, end_reason FROM live_quiz_episodes WHERE id = ANY($1::uuid[])', [[early.id, late.id]]);
    expect(rows.find((r) => r.id === early.id).status).toBe('cancelled');
    expect(rows.find((r) => r.id === late.id)).toMatchObject({ status: 'ended', end_reason: 'host_gone' });
    const regs = (await query('SELECT status FROM live_quiz_registrations WHERE episode_id = $1', [early.id])).rows;
    expect(regs.every((r) => r.status === 'cancelled')).toBe(true);
  });

  test('the longest live time ends the quiz; a host who never goes live has it cancelled', async () => {
    const long = await liveQuiz();
    await query("UPDATE live_quiz_episodes SET live_at = NOW() - INTERVAL '20 hours' WHERE id = $1", [long.id]);
    const noShow = await openQuiz();
    await registered(noShow.id, 'Waiting');
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() - INTERVAL '5 hours' WHERE id = $1", [noShow.id]);
    const done = await eventually(async () => {
      const { rows } = await query('SELECT id, status, end_reason FROM live_quiz_episodes WHERE id = ANY($1::uuid[])', [[long.id, noShow.id]]);
      return rows.find((r) => r.id === long.id).status === 'ended' && rows.find((r) => r.id === noShow.id).status === 'cancelled';
    }, 40_000);
    expect(done).toBe(true);
    expect((await query('SELECT end_reason FROM live_quiz_episodes WHERE id = $1', [long.id])).rows[0].end_reason).toBe('time_limit');
    expect((await query('SELECT cancel_reason FROM live_quiz_episodes WHERE id = $1', [noShow.id])).rows[0].cancel_reason).toMatch(/didn’t go live/);
  });
});

describe('a busy night', () => {
  test('many people opening the room at once: one call is created, and each person is saved to GetStream once', async () => {
    const q = await openQuiz();
    const people = await Promise.all(Array.from({ length: 6 }, (_, i) => player(`Crowd${i}`)));
    await Promise.all(people.map((p) => as(p).post(`/classes/${q.id}/register`)));

    const joins = await Promise.all([...people, ...people].map((p) => room(p, q.id).join()));
    expect(joins.every((j) => j.status === 200 && j.body.data.video?.callId === `lq-${q.id}`)).toBe(true);
    expect(streamCalls(new RegExp(`/call/default/lq-${q.id}$`))).toHaveLength(1);

    // Joining again (a reload) doesn't save the same person again.
    const saves = () => streamCalls(/\/api\/v2\/users$/).flatMap((c) => Object.keys(c.body.users || {}));
    const before = saves().filter((id) => id === String(people[0].id)).length;
    expect(before).toBe(1);
    await room(people[0], q.id).join();
    expect(saves().filter((id) => id === String(people[0].id)).length).toBe(1);
  });

  test('a quiz event GetStream turns away is sent again', async () => {
    const q = await liveQuiz();
    const tries = () => streamCalls(new RegExp(`lq-${q.id}/event$`)).filter((c) => c.body?.custom?.type === 'round_opened').length;
    behaviour.streamRefuseRate = 1;
    expect((await room(host, q.id).act('push')).status).toBe(200); // the host isn't held up
    // GetStream comes back right after turning the first try away.
    for (const deadline = Date.now() + 5_000; tries() === 0 && Date.now() < deadline; ) await sleep(10);
    behaviour.streamRefuseRate = 0;
    expect(tries()).toBe(1);
    expect(await eventually(() => tries() >= 2, 5_000)).toBe(true); // sent again, and taken
  });

  test('polling phones share the room for a moment, but never see an answer early and always see their own hand', async () => {
    const q = await liveQuiz();
    const pushed = await room(host, q.id).act('push');
    const roundId = pushed.body.data.round;
    const read = async (person) => (await room(person, q.id).state()).body.data;

    const first = await read(q.a);
    expect(first.round).toMatchObject({ id: roundId, status: 'open' });
    expect(first.me.hand).toBeNull();
    await hand(q.a, q.id);
    // Straight after: Ada's own hand is live even if the shared part is a moment old.
    expect((await read(q.a)).me.hand).toBe('up');
    const seen = await read(q.b);
    expect(JSON.stringify(seen)).not.toMatch(/correctIndex|runSheet/);

    // The host is never served a shared copy: the queue is there at once.
    expect((await read(host)).hands.queue.map((h) => h.userId)).toContain(q.a.id);

    // Once the round is won, everyone sees it within a moment.
    await room(host, q.id).act('pick', { userId: q.a.id });
    await answer(q.a, q.id, roundId, q.correct(1));
    expect(await eventually(async () => (await read(q.b)).round.status === 'won', 5_000)).toBe(true);
    expect((await read(q.b)).round.correctIndex).toBe(q.correct(1));
  });
});

describe('a whole class on one campus address', () => {
  test('polling the room has its own allowance and leaves the rest of the site’s untouched', async () => {
    const q = await liveQuiz();
    const address = `203.0.113.${1 + (Date.now() % 250)}`;
    const from = (person, method, path) => api(method, path, { token: person.token, headers: { 'X-Forwarded-For': address } });
    const left = (res) => Number(res.headers.get('ratelimit-remaining'));

    const before = await from(q.a, 'GET', `${BASE}/config`);
    expect(before.status).toBe(200);
    const polls = [];
    for (const person of [q.a, q.b, host]) for (let i = 0; i < 3; i++) polls.push(await from(person, 'GET', `${BASE}/room/${q.id}/state`));
    expect(polls.every((p) => p.status === 200)).toBe(true);
    // Nine room reads in between, yet only this second call counted against the
    // address's site-wide allowance (sign-in, payments and the rest stay usable).
    const after = await from(q.a, 'GET', `${BASE}/config`);
    expect(left(before) - left(after)).toBe(1);
  });
});

describe('when GetStream keeps failing', () => {
  test('staff who turned on the video trouble alert are told, and the quiz plays on', async () => {
    const staff = await makeStaff(['livequiz.view', 'livequiz.manage']);
    const turnedOn = await api('PUT', '/api/staff-alerts/livequiz.video_trouble', { token: staff.token, body: { enabled: true } });
    expect(turnedOn.status).toBe(200);
    expect(turnedOn.body.data.alerts.find((a) => a.key === 'livequiz.video_trouble')).toMatchObject({ enabled: true });
    const alerted = async () =>
      (await query("SELECT last_sent_at FROM staff_alert_settings WHERE user_id = $1 AND alert_key = 'livequiz.video_trouble'", [staff.id])).rows[0]?.last_sent_at;

    const q = await liveQuiz();
    behaviour.streamRefuseRate = 1; // GetStream turns everything away, retries included
    const roundId = (await room(host, q.id).act('push')).body.data.round;
    await hand(q.a, q.id);
    await room(host, q.id).act('pick', { userId: q.a.id });
    expect((await answer(q.a, q.id, roundId, (q.correct(1) + 1) % 3)).status).toBe(200);
    await hand(q.b, q.id);
    await room(host, q.id).act('pick', { userId: q.b.id });
    const right = await answer(q.b, q.id, roundId, q.correct(1));
    expect(right.body.data).toMatchObject({ correct: true }); // the game itself never waits on GetStream

    expect(await eventually(async () => Boolean(await alerted()), 30_000)).toBe(true);
    // Phones without live updates still see the truth by checking the room.
    expect((await room(q.b, q.id).state()).body.data.round).toMatchObject({ status: 'won', winnerId: q.b.id });
  });
});

describe('most quizzes live at once', () => {
  test('staff can cap it for their GetStream plan; off by default', async () => {
    const root = await getSuperAdmin();
    const cap = (value) => api('PUT', '/api/admin/settings/live_quiz_live_at_once_max?types=all', { token: root.token, body: { value } });
    const all = await api('GET', '/api/admin/settings?types=all', { token: root.token });
    const definition = all.body.data.groups.find((g) => g.key === 'live_quiz').settings.find((s) => s.key === 'live_quiz_live_at_once_max');
    expect(definition).toMatchObject({ value: 0 });

    const first = await openQuiz();
    const second = await openQuiz();
    const { rows } = await query("SELECT COUNT(*)::int AS n FROM live_quiz_episodes WHERE status = 'live'");
    try {
      expect((await cap(rows[0].n + 1)).status).toBe(200);
      expect((await room(host, first.id).act('go-live')).status).toBe(200);
      const blocked = await room(host, second.id).act('go-live');
      expect(blocked.status).toBe(409);
      expect(blocked.body.message).toMatch('Too many quizzes are live right now');
      expect(streamCalls(new RegExp(`/call/default/lq-${second.id}$`))).toHaveLength(0); // no call opened for nothing
      expect((await room(host, first.id).act('go-live')).status).toBe(200); // already live: unaffected

      expect((await cap(0)).status).toBe(200);
      expect((await room(host, second.id).act('go-live')).status).toBe(200);
    } finally {
      await cap(0);
    }
  });
});

describe('nobody to play', () => {
  test('Push waits until a contestant comes into the room; hosts see how many have', async () => {
    const q = await openQuiz();
    const signedUp = await player('Late');
    expect((await as(signedUp).post(`/classes/${q.id}/register`)).status).toBe(200);
    const live = await room(host, q.id).act('go-live');
    expect(live.body.data.state.playersJoined).toBe(0);

    const refused = await room(host, q.id).act('push');
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/Nobody has joined to play yet/);
    // A viewer doesn't count.
    await room(await player('Watcher'), q.id).join();
    expect((await room(host, q.id).act('push')).status).toBe(409);

    await room(signedUp, q.id).join();
    expect((await room(host, q.id).state()).body.data.playersJoined).toBe(1);
    expect((await room(host, q.id).act('push')).status).toBe(200);
    // Only hosts are told.
    expect((await room(signedUp, q.id).state()).body.data).not.toHaveProperty('playersJoined');
  });
});

describe('recording', () => {
  const file = (id, name, minutes = 3) => ({
    filename: name,
    url: `${require('./helpers/config').config.fakeGatewayUrl}/files/${name}`,
    session_id: 'session-1',
    start_time: new Date(Date.now() - minutes * 60_000).toISOString(),
    end_time: new Date().toISOString(),
  });

  test('the host records the whole quiz or parts of it; everyone sees it; it stops at the end', async () => {
    const q = await liveQuiz();
    expect((await room(q.a, q.id).act('recording', { action: 'start' })).status).toBe(403);

    const started = await room(host, q.id).act('recording', { action: 'start' });
    expect(started.status).toBe(200);
    expect(started.body.data).toMatchObject({ mode: 'manual', on: true, since: expect.any(String) });
    expect(streamCalls(/recordings\/composite\/start$/)).toHaveLength(1);
    expect((await room(q.a, q.id).state()).body.data.recording).toMatchObject({ on: true });
    expect(eventsOf(q.id).some((e) => e.type === 'recording' && e.recording.on)).toBe(true);

    const stopped = await room(host, q.id).act('recording', { action: 'stop' });
    expect(stopped.body.data).toMatchObject({ mode: 'manual', on: false });
    expect(streamCalls(/recordings\/composite\/stop$/)).toHaveLength(1);

    // The whole quiz: starts at once while live, and the end stops it.
    const full = await room(host, q.id).act('recording', { action: 'mode', mode: 'full' });
    expect(full.body.data).toMatchObject({ mode: 'full', on: true });
    expect((await room(host, q.id).act('end')).status).toBe(200);
    const [row] = (await query('SELECT recording_since FROM live_quiz_episodes WHERE id = $1', [q.id])).rows;
    expect(row.recording_since).toBeNull();
    expect(await eventually(() => streamCalls(/recordings\/composite\/stop$/).length === 2, 5000)).toBe(true);
  });

  test('choosing the whole quiz in the lobby starts it on going live', async () => {
    const q = await openQuiz();
    await registered(q.id, 'Ada');
    const chosen = await room(host, q.id).act('recording', { action: 'mode', mode: 'full' });
    expect(chosen.body.data).toMatchObject({ mode: 'full', on: false });
    expect((await room(host, q.id).act('recording', { action: 'start' })).status).toBe(409); // not live yet
    await room(host, q.id).act('go-live');
    expect(await eventually(async () => (await room(host, q.id).state()).body.data.recording.on, 5000)).toBe(true);
  });

  test('preview, save or discard, then share a saved one on the quiz page', async () => {
    const q = await liveQuiz();
    await room(host, q.id).act('recording', { action: 'start' });
    behaviour.streamRecordings = [file(q.id, `part-one-${RUN}.mp4`, 5), file(q.id, `part-two-${RUN}.mp4`, 2)];

    const listed = await room(host, q.id).state().then(() => as(host).get(`/room/${q.id}/recordings`));
    expect(listed.status).toBe(200);
    expect(listed.body.data.canSave).toBe(true);
    expect(listed.body.data.recordings).toHaveLength(2);
    expect(listed.body.data.recordings[0]).toMatchObject({ status: 'ready', previewUrl: expect.stringContaining('/files/part-one'), seconds: expect.any(Number) });
    expect((await as(q.a).get(`/room/${q.id}/recordings`)).status).toBe(403);

    const discarded = await room(host, q.id).act('recordings', { filename: `part-two-${RUN}.mp4`, action: 'discard' });
    expect(discarded.body.data.recordings.map((r) => r.filename)).toEqual([`part-one-${RUN}.mp4`]);

    await room(host, q.id).act('recordings', { filename: `part-one-${RUN}.mp4`, action: 'save' });
    expect(
      await eventually(async () => (await as(host).get(`/room/${q.id}/recordings`)).body.data.recordings[0]?.status === 'saved', 5000)
    ).toBe(true);
    const saved = (await as(host).get(`/room/${q.id}/recordings`)).body.data.recordings[0];
    expect(saved).toMatchObject({ id: expect.any(String), url: expect.stringContaining('quiz-recordings'), isPublic: false });
    expect((await room(host, q.id).act('recordings', { filename: 'missing.mp4', action: 'save' })).status).toBe(404);

    // Private until the host shares it.
    await query("UPDATE live_quiz_episodes SET status = 'ended', ended_at = NOW() WHERE id = $1", [q.id]);
    expect((await as(q.a).get(`/public/classes/${q.id}`)).body.data.replays).toEqual([]);
    const shared = await room(host, q.id).act(`recordings/${saved.id}/public`, { public: true });
    expect(shared.body.data.isPublic).toBe(true);
    expect((await as(q.a).get(`/public/classes/${q.id}`)).body.data.replays).toEqual([
      expect.objectContaining({ id: saved.id, url: saved.url }),
    ]);
    expect((await room(host, q.id).act('recordings/00000000-0000-0000-0000-000000000000/public', { public: true })).status).toBe(404);
  });
});
