/**
 * Repeating shows (step 6), end to end: adding episodes, deleting one draft
 * without touching the rest, the shared details locking once approved, the
 * show page, joining every upcoming episode in one payment (all or nothing),
 * and the season leaderboard.
 *
 * Quiz classes are staff-only in tests, so hosts and contestants are staff with
 * an unrelated permission.
 */
const { RUN, api, query, makeStaff, balance, ledger, closeDb } = require('./helpers/client');

const BASE = '/api/live-quiz';
let host;
let otherHost;
let reviewer;
let config;

beforeAll(async () => {
  host = await makeStaff(['audit.view'], { firstname: 'SeriesHost' });
  otherHost = await makeStaff(['audit.view'], { firstname: 'OtherHost' });
  reviewer = await makeStaff(['livequiz.view', 'livequiz.review']);
  config = (await api('GET', `${BASE}/config`, { token: host.token })).body.data;
});
afterAll(closeDb);

const as = (person) => ({
  get: (path) => api('GET', BASE + path, { token: person.token }),
  post: (path, body) => api('POST', BASE + path, { token: person.token, body: body ?? {} }),
  put: (path, body) => api('PUT', BASE + path, { token: person.token, body }),
  del: (path) => api('DELETE', BASE + path, { token: person.token }),
});
const player = (name) => makeStaff(['audit.view'], { firstname: name });
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const DAY = 86400_000;

async function setBalance(user, amount, currency = 'USD') {
  await query(
    `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 0, NOW(), NOW())
     ON CONFLICT (user_id, currency) DO UPDATE SET balance_available = EXCLUDED.balance_available`,
    [user.id, currency, Math.round(amount * 100)]
  );
}

const quiz = (extra = {}) => ({
  title: `Weekly night ${RUN}`,
  description: 'Every Friday.',
  currency: 'USD',
  startsAt: inHours(config.limits.noticeHours + 48),
  questions: Array.from({ length: config.limits.questionsMin }, (_, i) => ({
    text: `Series question ${i + 1} ${RUN}?`,
    options: ['Right', 'Wrong'],
    correctIndex: 0,
    difficulty: 'easy',
  })),
  rewards: {},
  ...extra,
});

/** A one-off quiz turned into a show of 1 + `more` weekly episodes. Returns the episodes, oldest first. */
async function weeklyShow(more = 2, extra = {}) {
  const created = await as(host).post('/classes', quiz(extra));
  expect(created.status).toBe(201);
  const added = await as(host).post(`/classes/${created.body.data.id}/episodes`, { every: 'week', count: more });
  expect(added.status).toBe(200);
  return added.body.data.series.episodes;
}

/** Fills an episode's questions (keeping its own date) and gets it approved. */
async function approve(episodeId, extra = {}) {
  const current = (await as(host).get(`/classes/${episodeId}`)).body.data;
  const saved = await as(host).put(`/classes/${episodeId}`, { ...quiz(extra), startsAt: current.startsAt, version: current.version });
  expect(saved.status).toBe(200);
  expect((await as(host).post(`/classes/${episodeId}/submit`)).status).toBe(200);
  const approved = await as(reviewer).post(`/admin/classes/${episodeId}/approve`);
  expect(approved.body.data.status).toBe('open');
  return approved.body.data;
}

describe('adding episodes', () => {
  test('weekly drafts follow the first one, with its settings and rewards but no questions', async () => {
    const first = await as(host).post('/classes', quiz({ pricePoints: 1, rewards: { positions: [3, 1] } }));
    const id = first.body.data.id;
    const added = await as(host).post(`/classes/${id}/episodes`, { every: 'week', count: 3 });
    expect(added.status).toBe(200);
    const { series } = added.body.data;
    expect(series.isSeries).toBe(true);
    expect(series.episodes.map((e) => e.number)).toEqual([1, 2, 3, 4]);
    const starts = series.episodes.map((e) => new Date(e.startsAt).getTime());
    expect(starts[1] - starts[0]).toBe(7 * DAY);
    expect(starts[3] - starts[2]).toBe(7 * DAY);

    const second = (await as(host).get(`/classes/${series.episodes[1].id}`)).body.data;
    expect(second).toMatchObject({ status: 'draft', title: `Weekly night ${RUN}`, pricePoints: 1, questions: [], rewards: { positions: [3, 1] } });
    expect(second.series).toMatchObject({ number: 2, isSeries: true, sharedLocked: false });

    // The host's list says which episode each is.
    const mine = (await as(host).get('/classes/mine')).body.data.items.filter((i) => series.episodes.some((e) => e.id === i.id));
    expect(mine.map((i) => i.episode).sort()).toEqual([1, 2, 3, 4]);
  });

  test('only the host can add, and a show stops at the most episodes allowed', async () => {
    const [first] = await weeklyShow(1);
    expect((await as(otherHost).post(`/classes/${first.id}/episodes`, { every: 'week', count: 1 })).status).toBe(404);
    expect((await as(host).post(`/classes/${first.id}/episodes`, { every: 'hourly', count: 1 })).status).toBe(400);
    const tooMany = await as(host).post(`/classes/${first.id}/episodes`, { every: 'day', count: 11 });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.message).toMatch(/you can add 10 more/);
  });

  test('deleting a draft episode leaves the rest of the show alone', async () => {
    const episodes = await weeklyShow(2);
    expect((await as(host).del(`/classes/${episodes[2].id}`)).status).toBe(200);
    expect((await as(host).get(`/classes/${episodes[0].id}`)).status).toBe(200);
    expect((await as(host).get(`/classes/${episodes[1].id}`)).status).toBe(200);
    expect((await as(host).get(`/classes/${episodes[2].id}`)).status).toBe(404);
  });
});

describe('shared details', () => {
  test('once an episode is approved, the show’s title and teams stay; each episode’s own content can still change', async () => {
    const episodes = await weeklyShow(1);
    await approve(episodes[0].id);

    const second = (await as(host).get(`/classes/${episodes[1].id}`)).body.data;
    expect(second.series.sharedLocked).toBe(true);
    const renamed = await as(host).put(`/classes/${episodes[1].id}`, { ...quiz({ title: 'A new name' }), startsAt: second.startsAt, version: second.version });
    expect(renamed.status).toBe(409);
    expect(renamed.body.message).toMatch(/shared by every episode/);
    const ownContent = await as(host).put(`/classes/${episodes[1].id}`, { ...quiz({ pricePoints: 2 }), startsAt: second.startsAt, version: second.version });
    expect(ownContent.status).toBe(200);

    // The reviewer is told the show was approved before.
    expect((await as(host).post(`/classes/${episodes[1].id}/submit`)).status).toBe(200);
    const detail = (await as(reviewer).get(`/admin/classes/${episodes[1].id}`)).body.data;
    expect(detail.series).toEqual({ number: 2, episodes: 2, sharedApproved: true });
  });
});

describe('the show page and joining every episode', () => {
  test('wallet: every upcoming episode in one payment, or none at all', async () => {
    const episodes = await weeklyShow(2, { pricePoints: 1 });
    for (const e of episodes) await approve(e.id, { pricePoints: 1 });
    const showId = (await as(host).get(`/classes/${episodes[0].id}`)).body.data.showId;
    const fee = config.pointValue.USD;

    const fan = await player('Fan');
    const page = await as(fan).get(`/public/shows/${showId}`);
    expect(page.status).toBe(200);
    expect(page.body.data.episodes.map((e) => e.number)).toEqual([1, 2, 3]);
    expect(page.body.data.joinAll).toMatchObject({ count: 3, pricePoints: 3, fees: { USD: { amount: 3 * fee } } });
    expect(page.body.data.episodes[0].fees).toMatchObject({ USD: { amount: fee } });
    expect((await as(fan).get(`/public/classes/${episodes[1].id}`)).body.data.series).toEqual({ showId, episode: 2 });

    // Short: nothing is charged and nobody is registered.
    await setBalance(fan, 2 * fee);
    const short = await as(fan).post(`/shows/${showId}/register-all`, { currency: 'USD' });
    expect(short.status).toBe(402);
    expect(short.body.details).toMatchObject({ currency: 'USD', amount: 3 * fee, balance: 2 * fee, shortfall: fee });
    expect(await balance(fan.id, 'USD')).toBe(2 * fee);
    expect((await query("SELECT COUNT(*)::int AS n FROM live_quiz_registrations WHERE user_id = $1 AND status = 'confirmed'", [fan.id])).rows[0].n).toBe(0);

    // Cards aren't offered for all at once.
    expect((await as(fan).post(`/shows/${showId}/register-all`, { method: 'card', currency: 'USD' })).status).toBe(400);

    // Enough: all three, three ledger rows, one call.
    await setBalance(fan, 10 * fee);
    const joined = await as(fan).post(`/shows/${showId}/register-all`, { currency: 'USD' });
    expect(joined.status).toBe(200);
    expect(joined.body.data.registered.map((r) => r.number)).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(joined.body.data.charged).toEqual({ amount: 3 * fee, currency: 'USD' });
    expect(await balance(fan.id, 'USD')).toBeCloseTo(7 * fee, 2);
    expect((await ledger(fan.id, 'USD')).filter((t) => /^LQREG-/.test(t.reference))).toHaveLength(3);
    expect((await as(fan).get(`/public/shows/${showId}`)).body.data.episodes.every((e) => e.registeredByMe)).toBe(true);

    // Again: already in everything.
    const again = await as(fan).post(`/shows/${showId}/register-all`, { currency: 'USD' });
    expect(again.status).toBe(409);
    expect(await balance(fan.id, 'USD')).toBeCloseTo(7 * fee, 2);
  });

  test('already in one episode: that one is skipped, the rest are joined', async () => {
    const episodes = await weeklyShow(1);
    for (const e of episodes) await approve(e.id);
    const showId = (await as(host).get(`/classes/${episodes[0].id}`)).body.data.showId;
    const fan = await player('Early');
    expect((await as(fan).post(`/classes/${episodes[0].id}/register`)).status).toBe(200);
    const joined = await as(fan).post(`/shows/${showId}/register-all`, {});
    expect(joined.status).toBe(200);
    expect(joined.body.data.registered.map((r) => r.id)).toEqual([episodes[1].id]);
    expect(joined.body.data.skipped).toEqual([expect.objectContaining({ id: episodes[0].id, reason: expect.stringMatching(/already registered/) })]);
    expect(joined.body.data.charged).toBeNull();
  });

  test('the season leaderboard adds up points across ended episodes; test players don’t count', async () => {
    const episodes = await weeklyShow(1);
    for (const e of episodes) await approve(e.id);
    const showId = (await as(host).get(`/classes/${episodes[0].id}`)).body.data.showId;
    const [ada, bola, tester] = [await player('Ada'), await player('Bola'), await player('Tester')];
    for (const e of episodes) {
      for (const p of [ada, bola, tester]) expect((await as(p).post(`/classes/${e.id}/register`)).status).toBe(200);
    }
    await query("UPDATE live_quiz_registrations SET is_test = true WHERE user_id = $1", [tester.id]);
    const score = (episodeId, userId, points, correct) =>
      query('INSERT INTO live_quiz_scores (episode_id, user_id, points, correct, answered) VALUES ($1, $2, $3, $4, $4)', [episodeId, userId, points, correct]);
    await score(episodes[0].id, ada.id, 30, 3);
    await score(episodes[0].id, bola.id, 40, 4);
    await score(episodes[0].id, tester.id, 99, 9);
    await score(episodes[1].id, ada.id, 20, 2);
    // Only the first has ended so far.
    await query("UPDATE live_quiz_episodes SET status = 'ended', ended_at = NOW() WHERE id = $1", [episodes[0].id]);

    let season = (await as(ada).get(`/public/shows/${showId}`)).body.data.season;
    expect(season.episodesPlayed).toBe(1);
    expect(season.people.map((p) => [p.name.split(' ')[0], p.rank, p.points])).toEqual([
      ['Bola', 1, 40],
      ['Ada', 2, 30],
    ]);
    expect(season.me).toMatchObject({ rank: 2, points: 30 });

    await query("UPDATE live_quiz_episodes SET status = 'ended', ended_at = NOW() WHERE id = $1", [episodes[1].id]);
    season = (await as(ada).get(`/public/shows/${showId}`)).body.data.season;
    expect(season.people[0]).toMatchObject({ rank: 1, points: 50, episodes: 2 });
    expect(season.people.some((p) => p.userId === tester.id)).toBe(false);
  });
});
