/**
 * Paying out a quiz class, end to end against the real server and database
 * (GetStream replaced by the local fake): prizes to winners' wallets, unused
 * rewards and the host's share of the entry fees back to the host, every
 * movement in the ledger, never twice, and all or nothing. Plus the staff
 * Live now screen: ending a live quiz, and cancelling one with full refunds.
 */
const { RUN, api, query, makeStaff, balance, ledger, closeDb } = require('./helpers/client');
const { startFakeGateways, stopFakeGateways, resetFakeGateways } = require('./helpers/fakeGateways');

const BASE = '/api/live-quiz';
let host;
let reviewer;
let manager;
let reader;
let config;

beforeAll(async () => {
  await startFakeGateways();
  host = await makeStaff(['audit.view'], { firstname: 'PayHost' });
  reviewer = await makeStaff(['livequiz.view', 'livequiz.review']);
  manager = await makeStaff(['livequiz.view', 'livequiz.manage']);
  reader = await makeStaff(['livequiz.view']);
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
  act: (action, body) => as(person).post(`/room/${id}/${action}`, body),
});
const player = (name) => makeStaff(['audit.view'], { firstname: name });
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cents = (n) => Math.round(n * 100);

async function setBalance(user, amount, currency = 'USD') {
  await query(
    `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 0, NOW(), NOW())
     ON CONFLICT (user_id, currency) DO UPDATE SET balance_available = EXCLUDED.balance_available`,
    [user.id, currency, cents(amount)]
  );
}

async function eventually(check, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(400);
  }
  return check();
}

const REWARDS = { positions: [3, 1], perCorrect: 0.5 };
const PRICE = () => Math.max(config.limits.priceMin, 1);
const value = () => config.pointValue.USD;

/** A paid USD quiz with rewards, approved (rewards held) and inside the go-live window. */
async function openQuiz({ rewards = REWARDS, price = PRICE() } = {}) {
  await setBalance(host, 10_000);
  const count = config.limits.questionsMin;
  const created = await as(host).post('/classes', {
    title: `Payout night ${RUN}`,
    description: 'Prizes!',
    currency: 'USD',
    startsAt: inHours(config.limits.noticeHours + 48),
    pricePoints: price,
    questions: Array.from({ length: count }, (_, i) => ({
      text: `Payout question ${i + 1} ${RUN}?`,
      options: ['Right', 'Wrong'],
      correctIndex: 0,
      difficulty: 'easy',
    })),
    rewards,
  });
  expect(created.status).toBe(201);
  expect((await as(host).post(`/classes/${created.body.data.id}/submit`)).status).toBe(200);
  const approved = await as(reviewer).post(`/admin/classes/${created.body.data.id}/approve`);
  expect(approved.body.data.status).toBe('open');
  const id = approved.body.data.id;
  await query("UPDATE live_quiz_episodes SET starts_at = NOW() + INTERVAL '10 minutes' WHERE id = $1", [id]);
  return { id, count };
}

async function contestant(id, name) {
  const person = await player(name);
  await setBalance(person, 100);
  const paid = await as(person).post(`/classes/${id}/register`, { method: 'wallet', currency: 'USD' });
  expect(paid.status).toBe(200);
  const joined = await room(person, id).join();
  return { ...person, seat: joined.body.data.seat };
}

/** One question won by `winner`. */
async function win(id, winner) {
  const pushed = await room(host, id).act('push');
  expect(pushed.status).toBe(200);
  expect((await room(winner, id).act('hand', { up: true, seat: winner.seat })).status).toBe(200);
  expect((await room(host, id).act('pick', { userId: winner.id })).status).toBe(200);
  const answered = await room(winner, id).act('answer', { roundId: pushed.body.data.round, option: 0, seat: winner.seat });
  expect(answered.body.data.correct).toBe(true);
}

const settlement = async (id) => (await query('SELECT * FROM live_quiz_settlements WHERE episode_id = $1', [id])).rows[0] ?? null;
const paidOut = (id) => eventually(async () => (await settlement(id))?.status === 'paid');

describe('paying out', () => {
  test('winners, unused rewards and the host’s share of the fees; in the ledger; only once', async () => {
    const q = await openQuiz();
    const ada = await contestant(q.id, 'Ada');
    const bola = await contestant(q.id, 'Bola');
    const chidi = await contestant(q.id, 'Chidi'); // plays, never wins
    expect((await room(host, q.id).act('go-live')).status).toBe(200);

    await win(q.id, ada);
    await win(q.id, bola);
    await win(q.id, ada);

    const before = {
      host: await balance(host.id, 'USD'),
      ada: await balance(ada.id, 'USD'),
      bola: await balance(bola.id, 'USD'),
      chidi: await balance(chidi.id, 'USD'),
    };
    const [hold] = (await query("SELECT * FROM live_quiz_escrow WHERE episode_id = $1 AND kind = 'reward_hold'", [q.id])).rows;
    expect(hold.status).toBe('held');

    expect((await room(host, q.id).act('end')).status).toBe(200);
    expect(await paidOut(q.id)).toBe(true);

    // Prizes: Ada 1st (3) + 2 correct (1); Bola 2nd (1) + 1 correct (0.5).
    expect(await balance(ada.id, 'USD')).toBeCloseTo(before.ada + (3 + 2 * 0.5) * value(), 2);
    expect(await balance(bola.id, 'USD')).toBeCloseTo(before.bola + (1 + 0.5) * value(), 2);
    expect(await balance(chidi.id, 'USD')).toBeCloseTo(before.chidi, 2);

    // The host: everything not won comes back, plus their share of 3 entry fees.
    const { summary } = await settlement(q.id);
    const fees = 3 * PRICE() * value();
    expect(summary.entryFees.USD.payments).toBe(3);
    expect(summary.entryFees.USD.host + summary.entryFees.USD.hallos).toBeCloseTo(fees, 2);
    expect(summary.entryFees.USD.host).toBeGreaterThanOrEqual(summary.entryFees.USD.hallos);
    const won = (3 + 1 + 3 * 0.5) * value();
    expect(summary.prizes).toBeCloseTo(won, 2);
    expect(summary.returned).toBeCloseTo(Number(hold.amount_minor) / 100 - won, 2);
    expect(await balance(host.id, 'USD')).toBeCloseTo(before.host + summary.returned + summary.entryFees.USD.host, 2);

    // The books: the hold is paid, every fee is settled, every credit is in the ledger.
    const [after] = (await query('SELECT status FROM live_quiz_escrow WHERE id = $1', [hold.id])).rows;
    expect(after.status).toBe('paid');
    const payments = (await query('SELECT status FROM live_quiz_payments WHERE episode_id = $1', [q.id])).rows;
    expect(payments.every((p) => p.status === 'settled')).toBe(true);
    const payouts = (await query('SELECT * FROM live_quiz_payouts WHERE episode_id = $1', [q.id])).rows;
    const rewardSide = payouts.filter((p) => p.kind !== 'fees').reduce((s, p) => s + Number(p.gross_minor), 0);
    expect(rewardSide).toBe(Number(hold.amount_minor));
    const adaLedger = await ledger(ada.id, 'USD');
    expect(adaLedger.some((t) => /^LQPAY-/.test(t.reference) && t.type === 'transfer_in')).toBe(true);
    const hostLedger = await ledger(host.id, 'USD');
    expect(hostLedger.some((t) => t.reference === `LQLEFT-${hold.id}`)).toBe(true);
    expect(hostLedger.some((t) => t.reference === `LQFEES-USD-${q.id}`)).toBe(true);

    // Again, twice at once, and from the sweep: nothing moves.
    const retries = await Promise.all([as(manager).post(`/admin/classes/${q.id}/retry-payout`), as(manager).post(`/admin/classes/${q.id}/retry-payout`)]);
    expect(retries.map((r) => r.status)).toEqual([200, 200]);
    await sleep(500);
    expect(await balance(ada.id, 'USD')).toBeCloseTo(before.ada + 4 * value(), 2);
    expect((await query('SELECT COUNT(*)::int AS n FROM live_quiz_payouts WHERE episode_id = $1', [q.id])).rows[0].n).toBe(payouts.length);

    // Results show what each person won.
    const adaResults = (await as(ada).get(`/room/${q.id}/results`)).body.data;
    expect(adaResults.prizes).toMatchObject({ status: 'paid', currency: 'USD', mine: { amount: expect.any(Number) } });
    expect(adaResults.prizes.mine.amount).toBeCloseTo(4 * value(), 2);
    expect(adaResults.prizes).not.toHaveProperty('host');
    expect((await as(chidi).get(`/room/${q.id}/results`)).body.data.prizes.mine).toBeNull();
    const hostResults = (await as(host).get(`/room/${q.id}/results`)).body.data;
    expect(hostResults.prizes.host.map((l) => l.kind).sort()).toEqual(['fees', 'leftover']);

    // Staff see the payout on the quiz.
    const detail = (await as(reader).get(`/admin/classes/${q.id}`)).body.data;
    expect(detail.payout).toMatchObject({ status: 'paid', summary: { winners: 2 } });
  });

  test('all or nothing: a payout that doesn’t add up pays nobody, is flagged, and can be retried', async () => {
    const q = await openQuiz({ price: 0 });
    const ada = await contestant(q.id, 'Ada');
    expect((await room(host, q.id).act('go-live')).status).toBe(200);
    await win(q.id, ada);

    // Break the books: the hold no longer covers the prizes.
    const [hold] = (await query("SELECT * FROM live_quiz_escrow WHERE episode_id = $1 AND kind = 'reward_hold'", [q.id])).rows;
    await query('UPDATE live_quiz_escrow SET amount_minor = 1 WHERE id = $1', [hold.id]);
    const adaBefore = await balance(ada.id, 'USD');
    expect((await room(host, q.id).act('end')).status).toBe(200);
    expect(await eventually(async () => (await settlement(q.id))?.status === 'failed')).toBe(true);
    expect(await balance(ada.id, 'USD')).toBe(adaBefore);
    expect((await query('SELECT COUNT(*)::int AS n FROM live_quiz_payouts WHERE episode_id = $1', [q.id])).rows[0].n).toBe(0);
    // The results say the prizes are delayed, instead of "working it out" forever.
    expect((await as(ada).get(`/room/${q.id}/results`)).body.data.prizes).toMatchObject({ status: 'pending', delayed: true });

    const live = (await as(reader).get('/admin/live')).body.data;
    expect(live.payoutsNeedingAttention.find((p) => p.id === q.id)).toMatchObject({ error: expect.stringMatching(/cost more than the held/) });
    expect((await as(manager).post(`/admin/classes/${q.id}/retry-payout`)).status).toBe(409);
    expect((await as(reader).post(`/admin/classes/${q.id}/retry-payout`)).status).toBe(403);

    // Fixed: the retry pays.
    await query('UPDATE live_quiz_escrow SET amount_minor = $2 WHERE id = $1', [hold.id, hold.amount_minor]);
    const retried = await as(manager).post(`/admin/classes/${q.id}/retry-payout`);
    expect(retried.status).toBe(200);
    expect(retried.body.data.status).toBe('paid');
    expect(await balance(ada.id, 'USD')).toBeCloseTo(adaBefore + (3 + 0.5) * value(), 2);
    expect((await as(reader).get('/admin/live')).body.data.payoutsNeedingAttention.some((p) => p.id === q.id)).toBe(false);
  });

  test('a quiz with no rewards and no fee still settles, and nobody is credited', async () => {
    const q = await openQuiz({ rewards: {}, price: 0 });
    const ada = await contestant(q.id, 'Ada');
    expect((await room(host, q.id).act('go-live')).status).toBe(200);
    await win(q.id, ada);
    const adaBefore = await balance(ada.id, 'USD');
    expect((await room(host, q.id).act('end')).status).toBe(200);
    expect(await paidOut(q.id)).toBe(true);
    expect(await balance(ada.id, 'USD')).toBe(adaBefore);
    expect((await as(ada).get(`/room/${q.id}/results`)).body.data.prizes).toMatchObject({ status: 'none', mine: null });
  });
});

describe('last week’s winners (quiz classes page)', () => {
  test('lists the top prize winners with short names; the host’s returned rewards and fees never count', async () => {
    const q = await openQuiz();
    const winner = await contestant(q.id, `Wina${RUN}`.slice(0, 20));
    await contestant(q.id, 'Loser');
    expect((await room(host, q.id).act('go-live')).status).toBe(200);
    await win(q.id, winner);
    await win(q.id, winner);
    expect((await room(host, q.id).act('end')).status).toBe(200);
    expect(await paidOut(q.id)).toBe(true);
    // Earlier runs' prizes become older than a week, so this quiz's winner leads.
    await query("UPDATE live_quiz_payouts SET created_at = created_at - INTERVAL '8 days' WHERE episode_id <> $1", [q.id]);

    const res = await api('GET', `${BASE}/public/winners`, { token: host.token });
    expect(res.status).toBe(200);
    const { items, days, pointsShort } = res.body.data;
    expect(days).toBe(7);
    expect(typeof pointsShort).toBe('string');
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThanOrEqual(3);
    items.forEach((w, i) => {
      expect(w).toMatchObject({ rank: i + 1, userId: expect.any(Number), name: expect.any(String), points: expect.any(Number), quizzes: expect.any(Number) });
      if (i) expect(w.points).toBeLessThanOrEqual(items[i - 1].points);
      // First name and an initial at most: never a full surname.
      expect(w.name).toMatch(/^\S+( [A-Z]\.)?$/);
    });
    // The host got money back (unused rewards, fees) but won nothing.
    expect(items.some((w) => w.userId === host.id)).toBe(false);

    // 1st place (3) plus 2 correct answers (0.5 each).
    expect(items[0]).toMatchObject({ rank: 1, userId: winner.id, points: 4, quizzes: 1 });
    expect(items[0].name.startsWith('Wina')).toBe(true);
  });
});

describe('the daily money check', () => {
  /** This test's problems only: other tests share the database. */
  const problemsFor = (run, ...ids) => run.problems.filter((p) => ids.includes(p.episodeId)).map((p) => p.problem);

  test('a real payout adds up; a tampered one, or money held for a cancelled quiz, is reported', async () => {
    const q = await openQuiz();
    const ada = await contestant(q.id, 'Ada');
    expect((await room(host, q.id).act('go-live')).status).toBe(200);
    await win(q.id, ada);
    expect((await room(host, q.id).act('end')).status).toBe(200);
    expect(await paidOut(q.id)).toBe(true);

    expect((await as(reader).post('/admin/money-check')).status).toBe(403);
    const clean = await as(manager).post('/admin/money-check');
    expect(clean.status).toBe(200);
    expect(clean.body.data.checked).toBeGreaterThanOrEqual(1);
    expect(problemsFor(clean.body.data, q.id)).toEqual([]);

    // Tamper with one payout; and leave a hold behind on a quiz marked cancelled.
    const [prize] = (await query("SELECT id, amount_minor FROM live_quiz_payouts WHERE episode_id = $1 AND kind = 'position'", [q.id])).rows;
    await query('UPDATE live_quiz_payouts SET amount_minor = amount_minor + 1 WHERE id = $1', [prize.id]);
    const stuck = await openQuiz({ price: 0 });
    await query("UPDATE live_quiz_episodes SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1", [stuck.id]);
    try {
      const found = (await as(manager).post('/admin/money-check')).body.data;
      expect(problemsFor(found, q.id)).toEqual(['1 payout doesn’t match the wallet records.']);
      expect(problemsFor(found, stuck.id)).toEqual([expect.stringMatching(/is still held, but the quiz is cancelled\.$/)]);

      // Staff see the latest run on Live now.
      const live = (await as(reader).get('/admin/live')).body.data;
      expect(live.moneyCheck).toMatchObject({ checkedAt: expect.any(String) });
      expect(problemsFor(live.moneyCheck, q.id, stuck.id)).toHaveLength(2);

      // Nothing moved: the check only reads.
      const [same] = (await query('SELECT status FROM live_quiz_escrow WHERE episode_id = $1', [stuck.id])).rows;
      expect(same.status).toBe('held');
    } finally {
      await query('UPDATE live_quiz_payouts SET amount_minor = $2 WHERE id = $1', [prize.id, prize.amount_minor]);
      await query("UPDATE live_quiz_episodes SET status = 'open', cancelled_at = NULL WHERE id = $1", [stuck.id]);
    }
  });
});

describe('Live now (staff)', () => {
  test('lists live quizzes; staff end one and it pays out', async () => {
    const q = await openQuiz({ price: 0 });
    const ada = await contestant(q.id, 'Ada');
    expect((await room(host, q.id).act('go-live')).status).toBe(200);
    await win(q.id, ada);

    const live = await as(reader).get('/admin/live');
    expect(live.status).toBe(200);
    const card = live.body.data.live.find((l) => l.id === q.id);
    expect(card).toMatchObject({ title: `Payout night ${RUN}`, contestants: 1, host: { id: host.id }, progress: { played: 1, total: q.count } });
    expect(card.joined).toBeGreaterThanOrEqual(1);

    expect((await as(reader).post(`/admin/classes/${q.id}/end-live`)).status).toBe(403);
    const ended = await as(manager).post(`/admin/classes/${q.id}/end-live`);
    expect(ended.status).toBe(200);
    expect(ended.body.data.status).toBe('ended');
    expect((await as(manager).post(`/admin/classes/${q.id}/end-live`)).status).toBe(409);
    expect(await paidOut(q.id)).toBe(true);
    const [row] = (await query('SELECT end_reason FROM live_quiz_episodes WHERE id = $1', [q.id])).rows;
    expect(row.end_reason).toBe('staff');
    expect((await as(reader).get('/admin/live')).body.data.live.some((l) => l.id === q.id)).toBe(false);
  });

  test('cancelling a live quiz refunds every entry fee and gives the rewards back', async () => {
    const q = await openQuiz();
    const hostAfterHold = await balance(host.id, 'USD');
    const ada = await contestant(q.id, 'Ada');
    const adaAfterPaying = await balance(ada.id, 'USD');
    expect((await room(host, q.id).act('go-live')).status).toBe(200);

    expect((await as(manager).post(`/admin/classes/${q.id}/cancel-live`, {})).status).toBe(400); // a reason is needed
    const cancelled = await as(manager).post(`/admin/classes/${q.id}/cancel-live`, { reason: 'The stream broke for everyone.' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe('cancelled');
    expect(await balance(ada.id, 'USD')).toBeCloseTo(adaAfterPaying + PRICE() * value(), 2);
    const [hold] = (await query("SELECT status, amount_minor FROM live_quiz_escrow WHERE episode_id = $1 AND kind = 'reward_hold'", [q.id])).rows;
    expect(hold.status).toBe('released');
    expect(await balance(host.id, 'USD')).toBeCloseTo(hostAfterHold + Number(hold.amount_minor) / 100, 2);
    expect(await settlement(q.id)).toBeNull(); // nothing to pay out
  });
});
