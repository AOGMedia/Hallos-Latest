/**
 * The real-AI layer with fake providers: no keys, no network, no database.
 * Covers reading replies safely, how each provider error is handled, daily
 * caps, sharing one request between games, the game's wait limit, and the
 * staff alert.
 */
jest.mock('../../config/db', () => ({ query: jest.fn(async () => [[]]) }));
jest.mock('../../modules/quizBots/knowledge/client', () => {
  const actual = jest.requireActual('../../modules/quizBots/knowledge/client');
  return { ...actual, callLane: jest.fn() };
});
jest.mock('../../modules/quizBots/settings', () => ({ isRegistered: () => true, setting: jest.fn(() => true) }));
jest.mock('../../modules/quizBots/knowledge/store', () => ({ lookup: jest.fn(), save: jest.fn(async () => {}) }));

const { buildMessages, parseReply } = require('../../modules/quizBots/knowledge/prompt');
const { classify, LaneError, callLane } = require('../../modules/quizBots/knowledge/client');
const { modelsFromEnv } = require('../../modules/quizBots/knowledge/lanes');
const chain = require('../../modules/quizBots/knowledge/chain');
const usage = require('../../modules/quizBots/knowledge/usage');
const store = require('../../modules/quizBots/knowledge/store');
const { getKnowledge } = require('../../modules/quizBots/knowledge');
const { createWatch, OUTAGE_MS } = require('../../modules/quizBots/knowledge/watch');

const Q = (n, extra = {}) => ({ questionText: `Question ${n}?`, options: { a: 'One', b: 'Two', c: 'Three', d: 'Four' }, ...extra });
const ENV_KEYS = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'GROQ_MODELS', 'GEMINI_MODELS', 'OPENROUTER_MODELS', 'CLOUDFLARE_MODELS'];
const saved = {};
beforeAll(() => ENV_KEYS.forEach((k) => (saved[k] = process.env[k])));
afterAll(() => ENV_KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))));

/** Two simple lanes: groq:g1 then gemini:m1, each allowed `perDay` requests. */
function twoLanes(perDay = 10) {
  ENV_KEYS.forEach((k) => delete process.env[k]);
  process.env.GROQ_API_KEY = 'test-groq';
  process.env.GEMINI_API_KEY = 'test-gemini';
  process.env.GROQ_MODELS = `g1@${perDay}`;
  process.env.GEMINI_MODELS = `m1@${perDay}`;
}

beforeEach(() => {
  chain._reset();
  usage._reset();
  callLane.mockReset();
  twoLanes();
});

const reply = (answers) => JSON.stringify({ answers });
const deadline = () => Date.now() + 10_000;

describe('what is sent and how replies are read', () => {
  test('only the question and its options are sent, numbered', () => {
    const [system, user] = buildMessages([{ ...Q(1), correctAnswer: 'c', id: 'secret-id' }]);
    expect(system.role).toBe('system');
    expect(user.content).toContain('1. Question 1?');
    expect(user.content).toContain('c) Three');
    expect(user.content).not.toContain('secret-id');
    expect(user.content).not.toMatch(/correct/i);
  });

  test('tolerates fences, thinking and chatter; keeps only real option letters', () => {
    const qs = [Q(1), Q(2), Q(3), Q(4)];
    const text = '<think>hmm</think> Sure! ```json\n' + reply([
      { n: 1, answer: 'B)', confidence: 85 },
      { n: 2, answer: 'Paris', confidence: 0.9 },
      { n: 3, answer: 'e', confidence: 0.9 }, // not an option here
      { n: 9, answer: 'a', confidence: 0.9 }, // not a question we asked
      { n: 4, answer: '(d) Four' },
    ]) + '\n```';
    const parsed = parseReply(text, qs);
    expect([...parsed.keys()].sort()).toEqual([0, 3]);
    expect(parsed.get(0)).toEqual({ answer: 'b', confidence: 0.85 });
    expect(parsed.get(3)).toEqual({ answer: 'd', confidence: 0.6 });
  });

  test('a reply that is not JSON is not usable', () => {
    expect(parseReply('I think the answer is B', [Q(1)])).toBeNull();
    expect(parseReply('', [Q(1)])).toBeNull();
  });

  test('model lists from the environment', () => {
    expect(modelsFromEnv('a/b@100, meta/x:free@7 ,plain')).toEqual([
      { id: 'a/b', perDay: 100, perMinute: 10 },
      { id: 'meta/x:free', perDay: 7, perMinute: 10 },
      { id: 'plain', perDay: 50, perMinute: 10 },
    ]);
  });
});

describe('provider errors', () => {
  const headers = (h) => ({ get: (k) => h[k.toLowerCase()] ?? null });
  test.each([
    [429, 'Rate limit reached for requests per minute', {}, 'rate_limited'],
    [429, 'Rate limit reached for model on requests per day (RPD)', {}, 'used_up'],
    [429, '{"error":{"message":"Rate limit exceeded: free-models-per-day"}}', {}, 'used_up'],
    [401, 'Invalid API Key', {}, 'auth'],
    [404, 'not found', {}, 'bad_model'],
    [400, 'The model `x` has been decommissioned', {}, 'bad_model'],
    [400, 'reasoning_effort is not supported with this model', {}, 'bad_option'],
    [400, 'messages is required', {}, 'bad_request'],
    [503, 'overloaded', {}, 'server'],
  ])('HTTP %s "%s" (headers %j) → %s', (status, body, h, kind) => {
    expect(classify(status, body, headers(h)).kind).toBe(kind);
  });

  test('Retry-After is honoured', () => {
    expect(classify(429, 'slow down', headers({ 'retry-after': '7' })).retryAfterMs).toBe(7000);
  });
});

describe('the chain', () => {
  test('falls through to the next service, and rests a busy one', async () => {
    callLane
      .mockRejectedValueOnce(new LaneError('rate_limited', 'busy', { retryAfterMs: 30_000 }))
      .mockResolvedValueOnce(reply([{ n: 1, answer: 'c', confidence: 0.8 }]));
    const result = await chain.ask([Q(1)], { deadlineAt: deadline() });
    expect(result.lane).toBe('gemini:m1');
    expect(result.answers.get(0)).toEqual({ answer: 'c', confidence: 0.8 });

    const groq = chain.lanesHealth().find((l) => l.id === 'groq:g1');
    expect(groq.state).toBe('busy');
    expect(groq.lastError.kind).toBe('rate_limited');

    // While it rests, nothing is sent to it.
    callLane.mockResolvedValueOnce(reply([{ n: 1, answer: 'a' }]));
    await chain.ask([Q(2)], { deadlineAt: deadline() });
    expect(callLane.mock.calls[2][0].id).toBe('gemini:m1');
  });

  test('used up for today rests until tomorrow; a wrong key is reported', async () => {
    callLane
      .mockRejectedValueOnce(new LaneError('used_up', 'per day'))
      .mockRejectedValueOnce(new LaneError('auth', 'bad key'));
    expect(await chain.ask([Q(1)], { deadlineAt: deadline() })).toBeNull();
    const states = Object.fromEntries(chain.lanesHealth().map((l) => [l.id, l.state]));
    expect(states).toMatchObject({ 'groq:g1': 'used_up', 'gemini:m1': 'wrong_key', 'openrouter:openrouter/free': 'no_key' });
    expect(chain.anyAvailable()).toBe(false);
  });

  test('a model that refuses our extra options is asked again without them', async () => {
    delete process.env.GEMINI_MODELS; // the default Gemini models carry an extra option
    delete process.env.GROQ_API_KEY;
    callLane
      .mockRejectedValueOnce(new LaneError('bad_option', 'reasoning_effort not supported'))
      .mockResolvedValueOnce(reply([{ n: 1, answer: 'b' }]));
    const result = await chain.ask([Q(1)], { deadlineAt: deadline() });
    expect(result.answers.get(0).answer).toBe('b');
    expect(callLane.mock.calls[0][2].withExtra).toBe(true);
    expect(callLane.mock.calls[1][2].withExtra).toBe(false);
    expect(callLane.mock.calls[1][0].id).toBe(callLane.mock.calls[0][0].id);
  });

  test('never passes a daily cap, and background work leaves room for live games', async () => {
    twoLanes(3);
    process.env.GEMINI_API_KEY = '';
    callLane.mockResolvedValue(reply([{ n: 1, answer: 'a' }]));
    // Background may use floor(3 * 0.7) = 2.
    expect(await chain.ask([Q(1)], { deadlineAt: deadline(), purpose: 'background' })).not.toBeNull();
    expect(await chain.ask([Q(1)], { deadlineAt: deadline(), purpose: 'background' })).not.toBeNull();
    expect(await chain.ask([Q(1)], { deadlineAt: deadline(), purpose: 'background' })).toBeNull();
    // A live game still gets the last one.
    expect(await chain.ask([Q(1)], { deadlineAt: deadline(), purpose: 'live' })).not.toBeNull();
    expect(await chain.ask([Q(1)], { deadlineAt: deadline(), purpose: 'live' })).toBeNull();
    expect(callLane).toHaveBeenCalledTimes(3);
  });

  test('three failures in a row rest a lane; an empty reply counts as one', async () => {
    process.env.GEMINI_API_KEY = '';
    callLane.mockResolvedValueOnce('no json here').mockRejectedValueOnce(new LaneError('server', '500')).mockRejectedValueOnce(new LaneError('timeout', 'slow'));
    for (let i = 0; i < 3; i++) await chain.ask([Q(1)], { deadlineAt: deadline() });
    expect(chain.lanesHealth()[0].state).toBe('failing');
  });

  test('no time left: nothing is sent', async () => {
    expect(await chain.ask([Q(1)], { deadlineAt: Date.now() + 100 })).toBeNull();
    expect(callLane).not.toHaveBeenCalled();
  });
});

describe('getKnowledge (what a game gets)', () => {
  const ids = ['q1', 'q2', 'q3'];
  const questions = ids.map((id, i) => ({ id, ...Q(i + 1) }));
  beforeEach(() => {
    store.save.mockClear();
    store.lookup.mockReset();
  });

  test('saved answers are used without asking anyone', async () => {
    store.lookup.mockResolvedValue(new Map(ids.map((id) => [id, { hash: `h${id}`, answer: 'b', confidence: 0.7 }])));
    const known = await getKnowledge(questions, { deadlineMs: 1000 });
    expect([...known.values()]).toEqual([{ answer: 'b', confidence: 0.7 }, { answer: 'b', confidence: 0.7 }, { answer: 'b', confidence: 0.7 }]);
    expect(callLane).not.toHaveBeenCalled();
  });

  test('missing ones are asked in one request, and two games share it', async () => {
    store.lookup.mockResolvedValue(new Map([
      ['q1', { hash: 'h1', answer: 'a', confidence: 0.9 }],
      ['q2', { hash: 'h2', answer: null }],
      ['q3', { hash: 'h3', answer: null, resting: true }], // couldn't be answered recently
    ]));
    let release;
    callLane.mockImplementation(() => new Promise((r) => (release = r)));
    const first = getKnowledge(questions, { deadlineMs: 2000 });
    const second = getKnowledge(questions, { deadlineMs: 2000 });
    await new Promise((r) => setTimeout(r, 20));
    release(reply([{ n: 1, answer: 'd', confidence: 0.6 }]));
    const [a, b] = await Promise.all([first, second]);
    expect(callLane).toHaveBeenCalledTimes(1);
    expect(callLane.mock.calls[0][1][1].content).toContain('1. Question 2?');
    expect(callLane.mock.calls[0][1][1].content).not.toContain('Question 3?');
    for (const known of [a, b]) {
      expect(known.get('q1')).toEqual({ answer: 'a', confidence: 0.9 });
      expect(known.get('q2')).toEqual({ answer: 'd', confidence: 0.6 });
      expect(known.has('q3')).toBe(false);
    }
    expect(store.save).toHaveBeenCalledTimes(1);
  });

  test('a slow service never holds up the game, and its answer is still kept', async () => {
    store.lookup.mockResolvedValue(new Map([['q1', { hash: 'h1', answer: null }]]));
    let release;
    callLane.mockImplementation(() => new Promise((r) => (release = r)));
    const started = Date.now();
    const known = await getKnowledge([questions[0]], { deadlineMs: 150 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(known.size).toBe(0); // plays from the built-in brain
    release(reply([{ n: 1, answer: 'c' }]));
    await new Promise((r) => setTimeout(r, 20));
    expect(store.save).toHaveBeenCalledWith([expect.objectContaining({ id: 'q1', hash: 'h1' })], expect.objectContaining({ lane: 'groq:g1' }));
  });

  test('switched off, or the database fails: no answers, no error', async () => {
    const settings = require('../../modules/quizBots/settings');
    settings.setting.mockReturnValueOnce(false);
    expect((await getKnowledge(questions, { deadlineMs: 100 })).size).toBe(0);
    expect(store.lookup).not.toHaveBeenCalled();

    store.lookup.mockRejectedValueOnce(new Error('db down'));
    jest.spyOn(console, 'warn').mockImplementationOnce(() => {});
    expect((await getKnowledge(questions, { deadlineMs: 100 })).size).toBe(0);
  });
});

describe('staff alert', () => {
  test('raised once after 10 minutes with no service, then quiet', () => {
    let now = 0;
    const notify = jest.fn();
    const lanes = [{ provider: 'Groq', model: 'g1', state: 'used_up' }, { provider: 'Gemini', model: 'm1', state: 'wrong_key' }];
    const watch = createWatch({ lanesHealth: () => lanes, notify, now: () => now });
    expect(watch.check(true)).toBe(false);
    now = OUTAGE_MS - 1;
    expect(watch.check(true)).toBe(false);
    now = OUTAGE_MS;
    expect(watch.check(true)).toBe(true);
    expect(notify).toHaveBeenCalledWith('quizbots.ai_unavailable', expect.objectContaining({ lines: expect.arrayContaining([expect.stringContaining('Groq: g1: today’s free allowance is used up')]) }));
    now += 60_000;
    expect(watch.check(true)).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test('not raised while switched off, or while any service is ready', () => {
    const notify = jest.fn();
    let now = 0;
    const off = createWatch({ lanesHealth: () => [{ state: 'used_up' }], notify, now: () => now });
    off.check(false);
    now = OUTAGE_MS * 2;
    expect(off.check(false)).toBe(false);
    const fine = createWatch({ lanesHealth: () => [{ state: 'ready' }, { state: 'used_up' }], notify, now: () => now });
    fine.check(true);
    now += OUTAGE_MS * 2;
    expect(fine.check(true)).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});
