/**
 * The Whop API client against a local stand-in: retries only when Whop may not
 * have received or handled the call, never on a refusal; idempotency keys on
 * writes; the circuit breaker; live and sandbox keys never mixed.
 */
const http = require('http');

let server;
let base;
let script = []; // what the stand-in answers, in order: { status, body, headers }
let seen = [];
const hanging = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      const next = script.length > 1 ? script.shift() : script[0] || { status: 200, body: {} };
      if (next.hang) return hanging.push(res); // doesn't answer in time: a timeout
      res.writeHead(next.status, { 'Content-Type': 'application/json', ...(next.headers || {}) });
      res.end(JSON.stringify(next.body ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => {
  while (hanging.length) hanging.pop().destroy();
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

let client;
beforeEach(() => {
  jest.resetModules();
  process.env.NODE_ENV = 'test';
  process.env.WHOP_API_BASE_FOR_TESTS = base;
  process.env.WHOP_API_KEY = 'live_key_unit';
  process.env.WHOP_ACCOUNT_ID = 'biz_live_unit';
  process.env.WHOP_SANDBOX_API_KEY = 'sandbox_key_unit';
  process.env.WHOP_SANDBOX_ACCOUNT_ID = 'biz_test_unit';
  process.env.WHOP_API_VERSION_DATE = '2026-12-23';
  client = require('../../modules/whop/client');
  client.resetForTests();
  script = [];
  seen = [];
});
afterAll(() => {
  for (const key of ['WHOP_API_BASE_FOR_TESTS', 'WHOP_API_KEY', 'WHOP_ACCOUNT_ID', 'WHOP_SANDBOX_API_KEY', 'WHOP_SANDBOX_ACCOUNT_ID', 'WHOP_API_VERSION_DATE']) delete process.env[key];
});

test('sends the right key for each mode, the version date, and an idempotency key on writes', async () => {
  script = [{ status: 200, body: { id: 'ch_1' } }];
  await client.post('/checkout_configurations', { a: 1 }, { mode: 'live', idempotencyKey: 'key-1' });
  await client.get('/payments/pay_1', { mode: 'test' });
  expect(seen[0].headers.authorization).toBe('Bearer live_key_unit');
  expect(seen[0].headers['idempotency-key']).toBe('key-1');
  expect(seen[0].headers['api-version-date']).toBe('2026-12-23');
  expect(seen[1].headers.authorization).toBe('Bearer sandbox_key_unit');
  expect(seen[1].headers['idempotency-key']).toBeUndefined();
});

test('refuses to write without an idempotency key', async () => {
  await expect(client.post('/payments/pay_1/refund', {}, { mode: 'live' })).rejects.toThrow(/Idempotency-Key/);
  expect(seen).toHaveLength(0);
});

test('retries a Whop outage with the same idempotency key, then succeeds', async () => {
  script = [{ status: 503, body: {} }, { status: 502, body: {} }, { status: 200, body: { id: 'ch_ok' } }];
  const result = await client.post('/checkout_configurations', {}, { mode: 'live', idempotencyKey: 'same' });
  expect(result).toEqual({ id: 'ch_ok' });
  expect(seen).toHaveLength(3);
  expect(new Set(seen.map((s) => s.headers['idempotency-key']))).toEqual(new Set(['same']));
});

test('never retries a refusal (4xx) and says it was definite', async () => {
  script = [{ status: 422, body: { error: { type: 'invalid_request_error', message: 'Bad plan', code: 'bad_plan' } } }];
  const error = await client.post('/checkout_configurations', {}, { mode: 'live', idempotencyKey: 'k' }).catch((e) => e);
  expect(error).toBeInstanceOf(client.WhopApiError);
  expect(error).toMatchObject({ status: 422, definite: true, code: 'bad_plan', message: 'Bad plan' });
  expect(seen).toHaveLength(1);
});

test('429 is retried, honouring Retry-After', async () => {
  script = [{ status: 429, body: {}, headers: { 'Retry-After': '0' } }, { status: 200, body: { ok: true } }];
  expect(await client.get('/payments', { mode: 'live' })).toEqual({ ok: true });
  expect(seen).toHaveLength(2);
});

test('gives up after the retries and reports an uncertain failure', async () => {
  script = [{ status: 500, body: {} }];
  const error = await client.get('/payments', { mode: 'live' }).catch((e) => e);
  expect(error.definite).toBe(false);
  expect(seen).toHaveLength(3);
});

test('a timeout is an uncertain failure', async () => {
  script = [{ hang: true }];
  const error = await client.get('/payments', { mode: 'live', timeoutMs: 200, retries: 0 }).catch((e) => e);
  expect(error).toMatchObject({ definite: false, message: expect.stringMatching(/too long/) });
});

test('opens the circuit after repeated failures, per mode, and reports it', async () => {
  script = [{ status: 503, body: {} }];
  for (let i = 0; i < 5; i += 1) await client.get('/payments', { mode: 'live', retries: 0 }).catch(() => {});
  expect(client.isOpen('live')).toBe(true);
  expect(client.health('live').circuit).toBe('open');
  const calls = seen.length;
  await expect(client.get('/payments', { mode: 'live' })).rejects.toBeInstanceOf(client.WhopUnavailableError);
  expect(seen.length).toBe(calls); // not even tried
  // The sandbox is unaffected.
  script = [{ status: 200, body: { ok: 1 } }];
  expect(await client.get('/payments', { mode: 'test' })).toEqual({ ok: 1 });
  // Health checks can still get through.
  expect(await client.get('/payments', { mode: 'live', ignoreBreaker: true })).toEqual({ ok: 1 });
  expect(client.isOpen('live')).toBe(false);
});

test('a missing key is a clear, definite error and nothing is sent', async () => {
  delete process.env.WHOP_SANDBOX_API_KEY;
  const error = await client.get('/payments', { mode: 'test' }).catch((e) => e);
  expect(error).toMatchObject({ definite: true, code: 'not_configured' });
  expect(seen).toHaveLength(0);
});

test('placeholder values from .env.example count as not set', () => {
  process.env.WHOP_API_KEY = 'your_whop_api_key';
  const config = require('../../modules/whop/config');
  expect(config.apiKey('live')).toBe('');
  expect(config.canCharge('live')).toBe(false);
});
