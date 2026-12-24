/**
 * Load test for quiz classes: several quizzes live at the same time, each with
 * contestants, viewers and a host, against the real server and a throwaway
 * database, with GetStream replaced by the local fake (optionally slow and
 * refusing some events, as on a busy night).
 *
 * Never runs against a real database or real GetStream: it uses the
 * integration test helpers, which refuse any database that isn't local and
 * named "...test...", and blank every real key.
 *
 *   INTEGRATION_DB_PORT=15433 INTEGRATION_DB_PASSWORD=... node tests/load/live-quiz-load.js
 *
 * Knobs (environment):
 *   LOAD_QUIZZES=6          quizzes live at once
 *   LOAD_PLAYERS=40         contestants per quiz
 *   LOAD_VIEWERS=20         viewers per quiz
 *   LOAD_QUESTIONS=5        questions played per quiz
 *   LOAD_VIDEO=off          off: every phone polls the room every 3 s (the worst
 *                           case, as when video can't connect). on: phones rely
 *                           on call events; only hosts re-read while hands are up.
 *   LOAD_PER_IP=1           people sharing one IP address (40 = a whole class on
 *                           one campus Wi-Fi)
 *   LOAD_STREAM_DELAY_MS=150  added to every fake GetStream answer
 *   LOAD_STREAM_REFUSE=0.05   share of quiz events GetStream turns away (429)
 *
 * Prints how long each kind of request took (p50/p95/p99/max), every error,
 * whether each quiz finished correctly, and what the server logged about events.
 * Exits 1 if any request failed with a 5xx or a quiz didn't finish.
 */
const { startServer, stopServer, serverLog } = require('../integration/helpers/server');
const { startFakeGateways, stopFakeGateways, behaviour, calls } = require('../integration/helpers/fakeGateways');
const { config } = require('../integration/helpers/config');
const { RUN, query, closeDb, makeUser, makeStaff, getSuperAdmin } = require('../integration/helpers/client');

const num = (name, fallback) => (process.env[name] === undefined || process.env[name] === '' ? fallback : Number(process.env[name]));
const OPTIONS = {
  quizzes: num('LOAD_QUIZZES', 6),
  players: num('LOAD_PLAYERS', 40),
  viewers: num('LOAD_VIEWERS', 20),
  questions: num('LOAD_QUESTIONS', 5),
  video: (process.env.LOAD_VIDEO || 'off') === 'on',
  perIp: Math.max(1, num('LOAD_PER_IP', 1)),
  streamDelayMs: num('LOAD_STREAM_DELAY_MS', 150),
  streamRefuse: num('LOAD_STREAM_REFUSE', 0.05),
};

const BASE = '/api/live-quiz';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.random() * (max - min);

// ---------- Timing every request ----------

const stats = new Map(); // label -> { times: [], statuses: Map }
const errors = []; // first few unexpected answers, for the report
let requests = 0;

function record(label, ms, status) {
  if (!stats.has(label)) stats.set(label, { times: [], statuses: new Map() });
  const s = stats.get(label);
  s.times.push(ms);
  s.statuses.set(status, (s.statuses.get(status) || 0) + 1);
}

let ipCounter = 0;
/** A fake phone: its own token and (shared or not) IP address. */
function device(person) {
  const n = ipCounter++;
  const ip = `10.${(Math.floor(n / OPTIONS.perIp) >> 16) & 255}.${(Math.floor(n / OPTIONS.perIp) >> 8) & 255}.${Math.floor(n / OPTIONS.perIp) & 255}`;
  return { ...person, ip };
}

/**
 * One request, timed. `expected` lists statuses that are a normal answer
 * (e.g. 409 when a hand is already up); anything else is kept as an error.
 */
async function call(who, method, path, { body, label, expected = [200, 201] } = {}) {
  const started = performance.now();
  let status = 0;
  let json = null;
  try {
    const res = await fetch(config.baseUrl + BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${who.token}`,
        'X-Forwarded-For': who.ip,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    status = res.status;
    const text = await res.text();
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 200) };
    }
  } catch (error) {
    status = 'network';
    json = { message: error.message };
  }
  requests += 1;
  record(label || `${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`, performance.now() - started, status);
  if (!expected.includes(status) && errors.length < 40) errors.push({ label: label || path, status, message: json?.message || json?.raw });
  return { status, body: json };
}

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);

// ---------- One quiz ----------

/**
 * Switches quiz classes on for everyone for the run and returns a function that
 * puts the setting back as it was, so the test database is left as found.
 */
async function enableQuizClasses() {
  const root = await getSuperAdmin();
  const headers = { Authorization: `Bearer ${root.token}`, 'Content-Type': 'application/json' };
  const url = `${config.baseUrl}/api/admin/settings/live_quiz_enabled?types=all`;
  const all = await (await fetch(`${config.baseUrl}/api/admin/settings?types=all`, { headers })).json();
  const before = all?.data?.groups?.flatMap((g) => g.settings).find((s) => s.key === 'live_quiz_enabled')?.value ?? false;
  const put = (value) => fetch(url, { method: 'PUT', headers, body: JSON.stringify({ value }) });
  const res = await put(true);
  if (res.status !== 200) throw new Error(`Couldn't switch quiz classes on (${res.status}): ${await res.text()}`);
  return async () => {
    if (before !== true) await put(before);
  };
}

async function setUpQuiz(n, reviewer, limits) {
  const host = device(await makeStaff(['audit.view'], { firstname: `Host${n}` }));
  const count = Math.max(OPTIONS.questions, limits.questionsMin);
  const created = await call(host, 'POST', '/classes', {
    label: 'setup',
    body: {
      title: `Load night ${n} ${RUN}`,
      description: 'Load test',
      currency: 'NGN',
      startsAt: new Date(Date.now() + (limits.noticeHours + 48) * 3600_000).toISOString(),
      maxContestants: Math.max(OPTIONS.players, 10),
      questions: Array.from({ length: count }, (_, i) => ({
        text: `Load question ${i + 1} of quiz ${n} ${RUN}?`,
        options: ['Alpha', 'Beta', 'Gamma'],
        correctIndex: i % 3,
        difficulty: 'easy',
      })),
      rewards: {},
    },
  });
  if (created.status !== 201) throw new Error(`Quiz ${n} not created: ${created.status} ${created.body?.message}`);
  const id = created.body.data.id;
  await call(host, 'POST', `/classes/${id}/submit`, { label: 'setup' });
  const approved = await call(reviewer, 'POST', `/admin/classes/${id}/approve`, { label: 'setup' });
  if (approved.body?.data?.status !== 'open') throw new Error(`Quiz ${n} not open after approval: ${approved.status} ${approved.body?.message}`);
  // Inside the go-live window, with timers long enough for slow answers.
  await query("UPDATE live_quiz_episodes SET starts_at = NOW() + INTERVAL '10 minutes', answer_seconds = 10 WHERE id = $1", [id]);
  await query('UPDATE live_quiz_episode_questions SET seconds = 45 WHERE episode_id = $1', [id]);

  const players = [];
  for (let i = 0; i < OPTIONS.players; i++) players.push(device(await makeUser({ firstname: `P${n}x${i}` })));
  const viewers = [];
  for (let i = 0; i < OPTIONS.viewers; i++) viewers.push(device(await makeUser({ firstname: `V${n}x${i}` })));
  return { n, id, host, players, viewers, count, done: false, outcome: [] };
}

/** A phone keeping its room fresh until the quiz ends. */
async function poller(quiz, who, { gapMs, onlyWhileHands = false }) {
  await sleep(jitter(0, gapMs));
  while (!quiz.done) {
    if (!onlyWhileHands || quiz.roundOpen) await call(who, 'GET', `/room/${quiz.id}/state`, { label: 'GET state (poll)' });
    await sleep(jitter(gapMs * 0.9, gapMs * 1.1));
  }
}

async function heartbeat(quiz) {
  while (!quiz.done) {
    await call(quiz.host, 'POST', `/room/${quiz.id}/heartbeat`);
    await sleep(15_000);
  }
}

async function playQuiz(quiz) {
  const { id, host, players, viewers } = quiz;
  const roomOf = (path) => `/room/${id}/${path}`;

  // Everyone registers at once (a shared link going round a group chat).
  await Promise.all(players.map((p) => call(p, 'POST', `/classes/${id}/register`, { label: 'POST register' })));

  // Everyone opens the room at once, a few minutes before the start.
  const seats = new Map();
  await Promise.all(
    [host, ...players, ...viewers].map(async (p) => {
      const joined = await call(p, 'POST', roomOf('join'), { label: 'POST join' });
      if (joined.body?.data?.seat) seats.set(p.id, joined.body.data.seat);
    })
  );

  const live = await call(host, 'POST', roomOf('go-live'), { label: 'POST go-live' });
  if (live.status !== 200) throw new Error(`Quiz ${quiz.n} didn't go live: ${live.status} ${live.body?.message}`);

  // Phones keeping up while it runs.
  const background = [heartbeat(quiz)];
  if (OPTIONS.video) {
    background.push(poller(quiz, host, { gapMs: 5000, onlyWhileHands: true }));
  } else {
    for (const p of [host, ...players, ...viewers]) background.push(poller(quiz, p, { gapMs: 3000 }));
  }

  for (let q = 1; q <= OPTIONS.questions; q++) {
    const pushed = await call(host, 'POST', roomOf('push'), { label: 'POST push' });
    const roundId = pushed.body?.data?.round;
    if (!roundId) {
      quiz.outcome.push(`question ${q}: push failed (${pushed.status} ${pushed.body?.message})`);
      continue;
    }
    quiz.roundOpen = true;

    // Most contestants put a hand up within a few seconds, all at once.
    const raising = players.filter(() => Math.random() < 0.7);
    await Promise.all(
      raising.map(async (p) => {
        await sleep(jitter(200, 2500));
        await call(p, 'POST', roomOf('hand'), { label: 'POST hand', body: { up: true, seat: seats.get(p.id) }, expected: [200, 409] });
      })
    );

    // The host picks from the queue until someone gets it right (at most 3 tries), then moves on.
    let settled = false;
    for (let attempt = 0; attempt < 3 && !settled; attempt++) {
      await sleep(jitter(800, 1500));
      const state = await call(host, 'GET', roomOf('state'), { label: 'GET state (host)' });
      const next = state.body?.data?.hands?.queue?.[0];
      if (!next) break;
      const picked = await call(host, 'POST', roomOf('pick'), { label: 'POST pick', body: { userId: next.userId }, expected: [200, 409] });
      if (picked.status !== 200) continue;
      const who = players.find((p) => p.id === next.userId);
      await sleep(jitter(1000, 3000));
      const right = (q - 1) % 3;
      const option = Math.random() < 0.6 ? right : (right + 1) % 3;
      const answered = await call(who, 'POST', roomOf('answer'), {
        label: 'POST answer',
        body: { roundId, option, seat: seats.get(who.id) },
        expected: [200, 409],
      });
      settled = answered.body?.data?.correct === true;
    }
    if (!settled) await call(host, 'POST', roomOf('skip'), { label: 'POST skip', expected: [200, 409] });
    quiz.roundOpen = false;
    await sleep(jitter(1500, 3000));
  }

  await call(host, 'POST', roomOf('end'), { label: 'POST end' });
  quiz.done = true;
  await Promise.all(background);

  // Everyone looks at the results at once.
  await Promise.all([host, ...players, ...viewers].map((p) => call(p, 'GET', roomOf('results'), { label: 'GET results' })));
}

// ---------- Checking the outcome ----------

async function check(quiz) {
  const problems = [...quiz.outcome];
  const [episode] = (await query('SELECT status, event_seq FROM live_quiz_episodes WHERE id = $1', [quiz.id])).rows;
  if (episode.status !== 'ended') problems.push(`status is ${episode.status}, not ended`);
  const rounds = (await query('SELECT status FROM live_quiz_rounds WHERE episode_id = $1', [quiz.id])).rows;
  if (rounds.length !== OPTIONS.questions) problems.push(`${rounds.length} rounds played, expected ${OPTIONS.questions}`);
  const stillOpen = rounds.filter((r) => r.status === 'open' || r.status === 'answering').length;
  if (stillOpen) problems.push(`${stillOpen} rounds still open`);
  const registered = Number((await query("SELECT COUNT(*) FROM live_quiz_registrations WHERE episode_id = $1 AND status = 'confirmed'", [quiz.id])).rows[0].count);
  if (registered !== OPTIONS.players) problems.push(`${registered} of ${OPTIONS.players} registered`);

  const sent = calls.filter((c) => c.gateway === 'getstream' && c.path.endsWith('/event') && c.path.includes(`lq-${quiz.id}`));
  const seqs = sent.map((c) => c.body?.custom?.seq).filter(Number.isFinite);
  const outOfOrder = seqs.some((s, i) => i > 0 && s < seqs[i - 1]);
  if (outOfOrder) problems.push('events reached GetStream out of order');
  return { quiz: quiz.n, registered, rounds: rounds.length, events: Number(episode.event_seq), problems };
}

// ---------- Run ----------

async function main() {
  console.log('Quiz classes load test', OPTIONS);
  behaviour.streamDelayMs = OPTIONS.streamDelayMs;
  behaviour.streamRefuseRate = OPTIONS.streamRefuse;
  await startFakeGateways();
  await startServer();
  let failed = false;
  let restoreSetting = async () => {};
  try {
    restoreSetting = await enableQuizClasses();
    const reviewer = device(await makeStaff(['livequiz.view', 'livequiz.review']));
    const someone = device(await makeUser());
    const cfg = (await call(someone, 'GET', '/config', { label: 'setup' })).body.data;

    console.log(`Setting up ${OPTIONS.quizzes} quizzes…`);
    const quizzes = [];
    for (let n = 1; n <= OPTIONS.quizzes; n++) quizzes.push(await setUpQuiz(n, reviewer, cfg.limits));
    stats.delete('setup');
    requests = 0;

    // Sample how many database connections are busy while it runs.
    let maxDb = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        const { rows } = await query("SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle'");
        maxDb = Math.max(maxDb, rows[0].n);
        await sleep(500);
      }
    })();

    console.log(`Playing ${OPTIONS.quizzes} quizzes at the same time…`);
    const started = Date.now();
    const results = await Promise.allSettled(quizzes.map(playQuiz));
    const seconds = (Date.now() - started) / 1000;
    sampling = false;
    await sampler;
    await sleep(1500); // let the last queued events go out

    // Report.
    console.log(`\n${requests} requests in ${seconds.toFixed(0)} s (${(requests / seconds).toFixed(1)}/s). Busiest moment: ${maxDb} database connections in use.\n`);
    const rows = [...stats.entries()].map(([label, s]) => {
      const sorted = [...s.times].sort((a, b) => a - b);
      const bad = [...s.statuses.entries()].filter(([status]) => ![200, 201, 409].includes(status));
      return {
        request: label,
        count: sorted.length,
        p50: Math.round(percentile(sorted, 50)),
        p95: Math.round(percentile(sorted, 95)),
        p99: Math.round(percentile(sorted, 99)),
        max: Math.round(sorted[sorted.length - 1] || 0),
        errors: bad.map(([status, n]) => `${status}×${n}`).join(' ') || '',
      };
    });
    console.table(rows);

    for (const [i, r] of results.entries()) {
      if (r.status === 'rejected') {
        failed = true;
        console.log(`Quiz ${i + 1} stopped: ${r.reason?.message}`);
      }
    }
    const checks = await Promise.all(quizzes.map(check));
    console.table(checks.map((c) => ({ quiz: c.quiz, registered: c.registered, rounds: c.rounds, events: c.events, problems: c.problems.join('; ') || 'none' })));
    if (checks.some((c) => c.problems.length)) failed = true;

    const fiveHundreds = [...stats.values()].reduce((sum, s) => sum + [...s.statuses.entries()].filter(([st]) => st === 'network' || Number(st) >= 500).reduce((a, [, n]) => a + n, 0), 0);
    const limited = [...stats.values()].reduce((sum, s) => sum + (s.statuses.get(429) || 0), 0);
    if (fiveHundreds) failed = true;
    const eventsSent = calls.filter((c) => c.gateway === 'getstream' && c.path.endsWith('/event')).length;
    const notSent = (serverLog().match(/Room event \S+ not sent/g) || []).length;
    console.log(`Server errors (5xx or no answer): ${fiveHundreds}. Turned away by our rate limits (429): ${limited}.`);
    console.log(`Quiz events sent to GetStream: ${eventsSent}; the server logged ${notSent} as not delivered (GetStream refusing ${Math.round(OPTIONS.streamRefuse * 100)}%).`);
    if (errors.length) {
      console.log('\nFirst unexpected answers:');
      console.table(errors.slice(0, 20));
    }
    console.log(failed ? '\nRESULT: problems found (see above).' : '\nRESULT: every quiz finished correctly with no server errors.');
  } finally {
    await restoreSetting().catch((e) => console.error('Couldn\'t put the quiz classes setting back:', e.message));
    await stopServer();
    await stopFakeGateways();
    await closeDb();
  }
  process.exit(failed ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  console.error(serverLog().split('\n').slice(-40).join('\n'));
  await stopServer().catch(() => {});
  await stopFakeGateways().catch(() => {});
  process.exit(1);
});
