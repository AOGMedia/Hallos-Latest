/**
 * The HTTP client against a local fake provider (no real services, no keys).
 */
const http = require('http');
const { callLane } = require('../../modules/quizBots/knowledge/client');

let server;
let url;
let handler;
let lastRequest;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      lastRequest = { headers: req.headers, body: JSON.parse(body || '{}') };
      handler(req, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
});
afterAll(() => new Promise((r) => server.close(r)));

const lane = (extra = {}) => ({
  id: 'fake:m', model: 'm', url: () => url, apiKey: () => 'k-123', headers: { 'X-Title': 'Hallos Quiz' }, jsonMode: true, extra: { reasoning_effort: 'low' }, ...extra,
});
const messages = [{ role: 'user', content: 'hi' }];

test('sends a normal chat request and returns the reply text', async () => {
  handler = (req, res) => res.end(JSON.stringify({ choices: [{ message: { content: '{"answers":[]}' } }] }));
  await expect(callLane(lane(), messages)).resolves.toBe('{"answers":[]}');
  expect(lastRequest.headers.authorization).toBe('Bearer k-123');
  expect(lastRequest.headers['x-title']).toBe('Hallos Quiz');
  expect(lastRequest.body).toMatchObject({ model: 'm', messages, response_format: { type: 'json_object' }, reasoning_effort: 'low' });

  await callLane(lane(), messages, { withExtra: false });
  expect(lastRequest.body).not.toHaveProperty('reasoning_effort');
});

test('a busy provider becomes rate_limited with its Retry-After', async () => {
  handler = (req, res) => {
    res.writeHead(429, { 'retry-after': '12' });
    res.end('{"error":{"message":"Rate limit reached for requests per minute"}}');
  };
  await expect(callLane(lane(), messages)).rejects.toMatchObject({ kind: 'rate_limited', retryAfterMs: 12000, status: 429 });
});

test('no answer in time becomes a timeout, and the error never shows the key', async () => {
  handler = () => {}; // never answers
  const error = await callLane(lane(), messages, { timeoutMs: 200 }).catch((e) => e);
  expect(error.kind).toBe('timeout');
  expect(String(error.message)).not.toContain('k-123');
});

test('no key: nothing is sent', async () => {
  lastRequest = null;
  await expect(callLane(lane({ apiKey: () => '' }), messages)).rejects.toMatchObject({ kind: 'auth' });
  expect(lastRequest).toBeNull();
});

test('an empty reply is bad_reply', async () => {
  handler = (req, res) => res.end(JSON.stringify({ choices: [{ message: { content: '' } }] }));
  await expect(callLane(lane(), messages)).rejects.toMatchObject({ kind: 'bad_reply' });
});
