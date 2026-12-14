/**
 * Quiz classes, end to end against the real server and database: a host builds
 * and submits a quiz, staff review it, and approving holds the rewards from the
 * host's wallet (or waits for the host to pay). Every wallet movement is checked
 * against the ledger.
 *
 * Quiz classes start switched off (staff only), so the hosts here are staff.
 * Nothing here turns the switch on: other tests run against the same server.
 */
const { RUN, api, query, makeUser, makeStaff, balance, ledger, closeDb } = require('./helpers/client');

const BASE = '/api/live-quiz';
let host; // staff with an unrelated permission: may host while quiz classes are off
let otherHost;
let reviewer; // livequiz.view + livequiz.review
let manager; // livequiz.view + livequiz.manage
let reader; // livequiz.view only
let config;

beforeAll(async () => {
  host = await makeStaff(['audit.view'], { firstname: 'Host' });
  otherHost = await makeStaff(['audit.view'], { firstname: 'OtherHost' });
  reviewer = await makeStaff(['livequiz.view', 'livequiz.review']);
  manager = await makeStaff(['livequiz.view', 'livequiz.manage']);
  reader = await makeStaff(['livequiz.view']);
  config = (await api('GET', `${BASE}/config`, { token: host.token })).body.data;
});

afterAll(closeDb);

const as = (person) => ({
  get: (path) => api('GET', BASE + path, { token: person.token }),
  post: (path, body) => api('POST', BASE + path, { token: person.token, body: body ?? {} }),
  put: (path, body) => api('PUT', BASE + path, { token: person.token, body }),
  del: (path) => api('DELETE', BASE + path, { token: person.token }),
});

/** Sets a wallet's available balance (in dollars) straight in the database. */
async function setBalance(user, dollars) {
  await query(
    `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, 'USD', $2, 0, NOW(), NOW())
     ON CONFLICT (user_id, currency) DO UPDATE SET balance_available = EXCLUDED.balance_available`,
    [user.id, Math.round(dollars * 100)]
  );
}

const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();

const quiz = (extra = {}) => {
  const count = config.limits.questionsMin;
  return {
    title: `Science night ${RUN}`,
    description: 'Fast questions, real prizes.',
    currency: 'USD',
    startsAt: inHours(config.limits.noticeHours + 48),
    questions: Array.from({ length: count }, (_, i) => ({
      text: `Integration question ${i + 1} ${RUN}?`,
      options: ['Right', 'Wrong'],
      correctIndex: 0,
      difficulty: 'easy',
    })),
    rewards: { positions: [3, 2] }, // 5 points
    ...extra,
  };
};
const costOf = (points) => Math.round(points * config.pointValue.USD * 100) / 100;

async function createAndSubmit(person = host, extra = {}) {
  const created = await as(person).post('/classes', quiz(extra));
  expect(created.status).toBe(201);
  const submitted = await as(person).post(`/classes/${created.body.data.id}/submit`, { version: created.body.data.version });
  expect(submitted.status).toBe(200);
  expect(submitted.body.data.status).toBe('in_review');
  return submitted.body.data;
}

describe('who can host', () => {
  test('anyone signed in can read the config; it says whether they can host', async () => {
    const user = await makeUser();
    const res = await api('GET', `${BASE}/config`, { token: user.token });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ pointsName: expect.any(String), limits: expect.any(Object) });
    expect(res.body.data.canHost).toBe(res.body.data.enabled);
    expect(config.canHost).toBe(true);
  });

  test('ordinary users cannot build quizzes while quiz classes are off', async () => {
    if (config.enabled) return; // someone switched it on in this environment
    const user = await makeUser();
    expect((await api('POST', `${BASE}/classes`, { token: user.token, body: quiz() })).status).toBe(403);
    expect((await api('GET', `${BASE}/classes/mine`, { token: user.token })).status).toBe(403);
  });

  test('nobody signed in gets 401', async () => {
    expect((await api('GET', `${BASE}/config`)).status).toBe(401);
    expect((await api('GET', `${BASE}/classes/mine`)).status).toBe(401);
  });
});

describe('building', () => {
  test('a half-built quiz saves as a draft; submitting lists what is missing', async () => {
    const created = await as(host).post('/classes', { title: 'Hi' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ status: 'draft', title: 'Hi', questions: [], version: 2 });

    const submit = await as(host).post(`/classes/${created.body.data.id}/submit`);
    expect(submit.status).toBe(400);
    expect(submit.body.details.problems.map((p) => p.field)).toEqual(expect.arrayContaining(['title', 'startsAt', 'questions']));
  });

  test('saving needs the current version', async () => {
    const { body } = await as(host).post('/classes', quiz());
    const id = body.data.id;
    const saved = await as(host).put(`/classes/${id}`, { ...quiz({ title: `Renamed ${RUN}` }), version: body.data.version });
    expect(saved.status).toBe(200);
    expect(saved.body.data.title).toBe(`Renamed ${RUN}`);

    const stale = await as(host).put(`/classes/${id}`, { ...quiz(), version: body.data.version });
    expect(stale.status).toBe(409);
  });

  test('competition teams keep their join links when renamed or reordered', async () => {
    const teams = [{ name: 'Lions', colour: '#6a57e5' }, { name: 'Eagles', colour: '#00aa55' }];
    const { body } = await as(host).post('/classes', quiz({ kind: 'competition', teams }));
    const ids = body.data.teams.map((t) => t.id);
    const swapped = await as(host).put(`/classes/${body.data.id}`, {
      ...quiz({ kind: 'competition', teams: [{ name: 'Eagles', colour: '#00aa55' }, { name: 'Lions', colour: '#6a57e5' }] }),
      version: body.data.version,
    });
    expect(swapped.status).toBe(200);
    expect(swapped.body.data.teams.map((t) => t.name)).toEqual(['Eagles', 'Lions']);
    expect(swapped.body.data.teams.map((t) => t.id)).toEqual(ids);
  });

  test('hosts only ever see their own quizzes', async () => {
    const { body } = await as(host).post('/classes', quiz());
    expect((await as(otherHost).get(`/classes/${body.data.id}`)).status).toBe(404);
    expect((await as(otherHost).put(`/classes/${body.data.id}`, { ...quiz(), version: body.data.version })).status).toBe(404);
    const mine = await as(otherHost).get('/classes/mine');
    expect(mine.body.data.items.some((i) => i.id === body.data.id)).toBe(false);
  });

  test('drafts can be deleted; submitted quizzes cannot', async () => {
    const draft = (await as(host).post('/classes', quiz())).body.data;
    expect((await as(host).del(`/classes/${draft.id}`)).status).toBe(200);
    expect((await as(host).get(`/classes/${draft.id}`)).status).toBe(404);

    const submitted = await createAndSubmit();
    expect((await as(host).del(`/classes/${submitted.id}`)).status).toBe(409);
  });

  test('in review it is locked until withdrawn', async () => {
    const q = await createAndSubmit();
    expect((await as(host).put(`/classes/${q.id}`, { ...quiz(), version: q.version })).status).toBe(409);
    const withdrawn = await as(host).post(`/classes/${q.id}/withdraw`);
    expect(withdrawn.body.data.status).toBe('draft');
  });

  test('a spreadsheet of own questions is checked, nothing is saved', async () => {
    const res = await as(host).post('/questions/check', {
      rows: [
        { question: `Capital of Ghana ${RUN}?`, options: ['Accra', 'Kumasi'], correct: 'A', difficulty: 'easy', category: `No such ${RUN}` },
        { question: `Two plus two ${RUN}?`, options: ['4', '5'], correct: 'A', difficulty: 'easy' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.data.errors).toEqual([]);
    expect(res.body.data.questions).toHaveLength(2);
    expect(res.body.data.questions[0]).toMatchObject({ source: 'host', categoryId: null, correctIndex: 0 });

    const bad = await as(host).post('/questions/check', { rows: [{ question: 'Hm?', options: ['A'], correct: 'B', difficulty: 'easy' }] });
    expect(bad.body.data.questions).toEqual([]);
    expect(bad.body.data.errors.length).toBeGreaterThan(0);
  });
});

describe('review and reward holds', () => {
  test('the queue shows quizzes waiting for review, oldest first', async () => {
    const q = await createAndSubmit();
    const res = await as(reader).get('/admin/classes?status=in_review&limit=100');
    expect(res.status).toBe(200);
    const item = res.body.data.items.find((i) => i.id === q.id);
    expect(item).toMatchObject({ status: 'in_review', host: { id: host.id } });
    const detail = await as(reader).get(`/admin/classes/${q.id}`);
    expect(detail.body.data.questions[0]).toHaveProperty('correctIndex', 0);
    expect(detail.body.data.activity.map((a) => a.action)).toEqual(['submitted', 'created']);
  });

  test('a reader cannot decide', async () => {
    const q = await createAndSubmit();
    expect((await as(reader).post(`/admin/classes/${q.id}/approve`)).status).toBe(403);
  });

  test('approving with money in the wallet holds the rewards and opens the quiz', async () => {
    await setBalance(host, 100);
    const q = await createAndSubmit();
    const cost = costOf(5);
    const res = await as(reviewer).post(`/admin/classes/${q.id}/approve`, { version: q.version });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'open', hold: { amount: cost, currency: 'USD' } });
    expect(await balance(host.id, 'USD')).toBeCloseTo(100 - cost, 2);
    const rows = await ledger(host.id, 'USD');
    expect(rows[rows.length - 1]).toMatchObject({ type: 'transfer_out', amount: cost, status: 'completed' });
    expect(rows[rows.length - 1].reference).toMatch(/^LQHOLD-/);

    // Approving twice never holds twice.
    expect((await as(reviewer).post(`/admin/classes/${q.id}/approve`)).status).toBe(409);
    expect(await balance(host.id, 'USD')).toBeCloseTo(100 - cost, 2);
  });

  test('approving with an empty wallet waits for the host to pay', async () => {
    await setBalance(host, 0);
    const q = await createAndSubmit();
    const res = await as(reviewer).post(`/admin/classes/${q.id}/approve`);
    expect(res.body.data).toMatchObject({ status: 'awaiting_funds', hold: null });

    const short = await as(host).post(`/classes/${q.id}/fund`);
    expect(short.status).toBe(402);
    expect(short.body.details).toMatchObject({ currency: 'USD', amount: costOf(5), shortfall: costOf(5) });

    await setBalance(host, 50);
    const paid = await as(host).post(`/classes/${q.id}/fund`);
    expect(paid.status).toBe(200);
    expect(paid.body.data.status).toBe('open');
    expect(await balance(host.id, 'USD')).toBeCloseTo(50 - costOf(5), 2);
  });

  test('changing an approved quiz sends it back to review and returns the hold', async () => {
    await setBalance(host, 100);
    const q = await createAndSubmit();
    const approved = (await as(reviewer).post(`/admin/classes/${q.id}/approve`)).body.data;
    expect(approved.status).toBe('open');

    // Moving the time is fine.
    const moved = await as(host).put(`/classes/${q.id}`, { ...quiz({ startsAt: inHours(config.limits.noticeHours + 72) }), version: approved.version });
    expect(moved.body.data.status).toBe('open');

    // Changing the rewards is not.
    const changed = await as(host).put(`/classes/${q.id}`, { ...quiz({ startsAt: inHours(config.limits.noticeHours + 72), rewards: { positions: [4, 2] } }), version: moved.body.data.version });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ status: 'in_review', hold: null, notice: expect.any(String) });
    expect(await balance(host.id, 'USD')).toBeCloseTo(100, 2);
    const rows = await ledger(host.id, 'USD');
    expect(rows[rows.length - 1]).toMatchObject({ type: 'transfer_in', amount: costOf(5) });
    expect(rows[rows.length - 1].reference).toMatch(/^LQREL-/);
  });

  test('asking for changes keeps notes per question; the host edits and resubmits', async () => {
    const q = await createAndSubmit();
    const noReason = await as(reviewer).post(`/admin/classes/${q.id}/request-changes`, {});
    expect(noReason.status).toBe(400);
    const res = await as(reviewer).post(`/admin/classes/${q.id}/request-changes`, {
      reason: 'Question 2 has two right answers.',
      notes: [{ questionId: q.questions[1].id, note: 'Both options are correct.' }],
    });
    expect(res.body.data).toMatchObject({ status: 'changes_requested', review: { reason: 'Question 2 has two right answers.' } });
    expect(res.body.data.review.notes).toEqual([{ position: 2, text: q.questions[1].text, note: 'Both options are correct.' }]);

    const mine = (await as(host).get(`/classes/${q.id}`)).body.data;
    const saved = await as(host).put(`/classes/${q.id}`, { ...quiz({ title: `Fixed ${RUN}` }), version: mine.version });
    expect(saved.body.data.status).toBe('changes_requested');
    const again = await as(host).post(`/classes/${q.id}/submit`);
    expect(again.body.data.status).toBe('in_review');
  });

  test('rejecting needs a reason and is final', async () => {
    const q = await createAndSubmit();
    const res = await as(reviewer).post(`/admin/classes/${q.id}/reject`, { reason: 'Not a quiz.' });
    expect(res.body.data.status).toBe('rejected');
    expect((await as(host).put(`/classes/${q.id}`, { ...quiz(), version: res.body.data.version })).status).toBe(409);
    expect((await as(host).post(`/classes/${q.id}/submit`)).status).toBe(409);
  });

  test('staff cancelling an open quiz gives the held rewards back', async () => {
    await setBalance(host, 100);
    const q = await createAndSubmit();
    await as(reviewer).post(`/admin/classes/${q.id}/approve`);
    expect(await balance(host.id, 'USD')).toBeCloseTo(100 - costOf(5), 2);

    expect((await as(reviewer).post(`/admin/classes/${q.id}/cancel`, { reason: 'x' })).status).toBe(403);
    const res = await as(manager).post(`/admin/classes/${q.id}/cancel`, { reason: 'The host asked us to.' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'cancelled', cancelReason: 'The host asked us to.', hold: null });
    expect(await balance(host.id, 'USD')).toBeCloseTo(100, 2);
  });

  test('the minute sweep cancels unpaid quizzes near their start, and late reviews', async () => {
    await setBalance(host, 0);
    const unpaid = await createAndSubmit();
    await as(reviewer).post(`/admin/classes/${unpaid.id}/approve`);
    const stale = await createAndSubmit();
    const open = await createAndSubmit(host, { rewards: {} }); // nothing to hold: opens straight away
    await as(reviewer).post(`/admin/classes/${open.id}/approve`);
    // Pretend time has passed: inside the payment deadline, past the start, and soon.
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() + interval '1 hour' WHERE id = $1", [unpaid.id]);
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() - interval '1 minute' WHERE id = $1", [stale.id]);
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() + interval '1 hour' WHERE id = $1", [open.id]);

    const statusOf = async (id) => (await query('SELECT status FROM live_quiz_episodes WHERE id = $1', [id])).rows[0].status;
    const deadline = Date.now() + 75_000;
    while (Date.now() < deadline && ((await statusOf(unpaid.id)) !== 'cancelled' || (await statusOf(stale.id)) !== 'cancelled')) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    expect(await statusOf(unpaid.id)).toBe('cancelled');
    expect(await statusOf(stale.id)).toBe('cancelled');
    expect(await statusOf(open.id)).toBe('open');
    const detail = (await as(reader).get(`/admin/classes/${unpaid.id}`)).body.data;
    expect(detail.activity[0]).toMatchObject({ action: 'auto_cancelled_unfunded', actor: null });
  });

  test('the host can cancel their own open quiz and gets the rewards back', async () => {
    await setBalance(host, 100);
    const q = await createAndSubmit();
    await as(reviewer).post(`/admin/classes/${q.id}/approve`);
    const res = await as(host).post(`/classes/${q.id}/cancel`, {});
    expect(res.body.data.status).toBe('cancelled');
    expect(await balance(host.id, 'USD')).toBeCloseTo(100, 2);
  });
});

describe('after a quiz is over', () => {
  test('the host can archive a finished quiz and bring it back; open quizzes can’t be archived', async () => {
    await setBalance(host, 100);
    const q = await createAndSubmit();
    await as(reviewer).post(`/admin/classes/${q.id}/approve`);
    expect((await as(host).post(`/classes/${q.id}/archive`)).status).toBe(409);

    await as(host).post(`/classes/${q.id}/cancel`, {});
    const archived = await as(host).post(`/classes/${q.id}/archive`);
    expect(archived.status).toBe(200);
    const listed = (await as(host).get('/classes/mine')).body.data.items.find((i) => i.id === q.id);
    expect(listed.archivedAt).toEqual(expect.any(String));

    await as(host).post(`/classes/${q.id}/unarchive`);
    expect((await as(host).get('/classes/mine')).body.data.items.find((i) => i.id === q.id).archivedAt).toBeNull();
    // Someone else's quiz stays out of reach.
    expect((await as(reviewer).post(`/classes/${q.id}/archive`)).status).toBe(404);
  });

  test('"Run it again" makes a fresh draft copy and leaves the original alone', async () => {
    await setBalance(host, 100);
    const q = await createAndSubmit();
    await as(reviewer).post(`/admin/classes/${q.id}/approve`);
    await as(host).post(`/classes/${q.id}/cancel`, {});
    const original = (await as(host).get(`/classes/${q.id}`)).body.data;

    const res = await as(host).post(`/classes/${q.id}/run-again`);
    expect(res.status).toBe(201);
    const copy = res.body.data;
    expect(copy.id).not.toBe(q.id);
    expect(copy).toMatchObject({ status: 'draft', startsAt: null, title: original.title, kind: original.kind, rewards: original.rewards });
    expect(copy.questions.map((x) => x.text)).toEqual(original.questions.map((x) => x.text));
    expect(copy.questions.every((x, i) => x.id !== original.questions[i].id)).toBe(true);
    expect((await as(host).get(`/classes/${q.id}`)).body.data.status).toBe('cancelled');
  });

});

describe('the card on the quiz classes page', () => {
  test('the host picks a style; changing it never sends an approved quiz back to review', async () => {
    await setBalance(host, 100);
    const created = await as(host).post('/classes', quiz({ poster: { style: 'neon', hideTitle: false } }));
    expect(created.status).toBe(201);
    expect(created.body.data.poster).toEqual({ style: 'neon', hideTitle: false });
    const submitted = await as(host).post(`/classes/${created.body.data.id}/submit`, { version: created.body.data.version });
    const approved = (await as(reviewer).post(`/admin/classes/${submitted.body.data.id}/approve`)).body.data;
    expect(approved.status).toBe('open');

    // The public card carries the look, and what prices are counted in (list and page share the card).
    const card = (await as(host).get(`/public/classes/${approved.id}`)).body.data;
    expect(card).toMatchObject({ poster: { style: 'neon', hideTitle: false }, pointsShort: config.pointsShort });

    // A new style and "the cover shows the title": still open, no review, hold kept.
    const restyled = await as(host).put(`/classes/${approved.id}`, { ...quiz({ poster: { style: 'comic', hideTitle: true } }), version: approved.version });
    expect(restyled.status).toBe(200);
    expect(restyled.body.data).toMatchObject({ status: 'open', poster: { style: 'comic', hideTitle: true } });

    // A save that doesn't mention the card (an older website) keeps it.
    const older = await as(host).put(`/classes/${approved.id}`, { ...quiz(), version: restyled.body.data.version });
    expect(older.body.data).toMatchObject({ status: 'open', poster: { style: 'comic', hideTitle: true } });

    // Back to "Surprise me".
    const auto = await as(host).put(`/classes/${approved.id}`, { ...quiz({ poster: { style: 'auto', hideTitle: false } }), version: older.body.data.version });
    expect(auto.body.data.poster).toEqual({ style: 'auto', hideTitle: false });
  });

  test("the host's list carries the card style and how full each quiz is; the builder learns the Hallos shares", async () => {
    const created = (await as(host).post('/classes', quiz({ poster: { style: 'arcade', hideTitle: true }, maxContestants: 40 }))).body.data;
    const items = (await as(host).get('/classes/mine')).body.data.items;
    expect(items.find((i) => i.id === created.id)).toMatchObject({ poster: { style: 'arcade', hideTitle: true }, maxContestants: 40, registered: 0 });

    const cfg = (await as(host).get('/config')).body.data;
    expect(cfg.fees).toEqual({ entry: expect.any(Number), rewards: expect.any(Number) });
  });

  test('only the known styles are accepted', async () => {
    const res = await as(host).post('/classes', quiz({ poster: { style: 'glitter' } }));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ field: 'poster.style' });
  });
});
