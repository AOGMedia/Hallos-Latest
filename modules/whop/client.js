/**
 * The one way Hallos talks to the Whop API.
 *
 *  - Mode: each call goes to production (live) or the sandbox (test). By default
 *    the mode of the current request is used (see services/gatewayModeService.js);
 *    callers that act on a stored payment pass the mode that payment was made in.
 *  - Retries: only when the call may not have reached Whop or Whop had a
 *    problem (no answer, timeout, 429, 5xx), with exponential backoff and
 *    jitter, honouring Retry-After. Never on a 4xx: Whop said no, and asking
 *    again won't change that.
 *  - Idempotency: every POST carries an Idempotency-Key, so a retry can never
 *    create a second checkout, refund or payout.
 *  - Circuit breaker: after repeated failures Whop is treated as down for a
 *    short while, so buyers get a fast answer (and failover, if switched on)
 *    instead of waiting on timeouts.
 *  - Keys never reach the logs.
 */
const axios = require('axios');
const config = require('./config');

class WhopApiError extends Error {
  /**
   * `definite`: Whop answered and refused (4xx). Nothing happened on Whop's side.
   * Otherwise uncertain: no answer or a Whop-side error; it may or may not have happened.
   */
  constructor(message, { status = null, code = null, type = null, definite = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'WhopApiError';
    this.status = status;
    this.code = code;
    this.type = type;
    this.definite = definite;
    this.retryAfterMs = retryAfterMs;
  }
}

class WhopUnavailableError extends WhopApiError {
  constructor(message = 'Whop isn’t answering right now.') {
    super(message, { definite: false });
    this.name = 'WhopUnavailableError';
  }
}

const TIMEOUT_MS = 15000;
const MAX_RETRIES = 2;
const BREAKER_THRESHOLD = 5;
// The integration tests shorten the cooldown (only honoured when NODE_ENV is "test").
const BREAKER_COOLDOWN_MS =
  (process.env.NODE_ENV === 'test' && Number(process.env.WHOP_BREAKER_COOLDOWN_MS_FOR_TESTS)) || 60 * 1000;
const baseDelayMs = () => (process.env.NODE_ENV === 'test' ? 5 : 400);
const MAX_DELAY_MS = 5000;

// One breaker per mode: a sandbox outage must not block live checkouts.
const breakers = { live: { failures: 0, openUntil: 0 }, test: { failures: 0, openUntil: 0 } };
// Recent outcomes, for the admin health panel.
const recent = { live: [], test: [] };
const RECENT_MAX = 200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function currentMode() {
  try {
    return require('../../services/gatewayModeService').modeFor('whop');
  } catch {
    return 'live';
  }
}

function track(mode, ok, ms, status) {
  const list = recent[mode];
  list.push({ at: Date.now(), ok, ms, status });
  if (list.length > RECENT_MAX) list.shift();
}

function recordFailure(mode) {
  const b = breakers[mode];
  b.failures += 1;
  if (b.failures >= BREAKER_THRESHOLD) b.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
}

function recordSuccess(mode) {
  breakers[mode].failures = 0;
  breakers[mode].openUntil = 0;
}

const isOpen = (mode) => breakers[mode].openUntil > Date.now();

function retryAfterMs(headers) {
  const value = headers?.['retry-after'];
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 10000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(Math.max(0, date - Date.now()), 10000) : null;
}

function toError(error) {
  if (error instanceof WhopApiError) return error;
  const res = error.response;
  if (!res) {
    return new WhopApiError(error.code === 'ECONNABORTED' ? 'Whop took too long to answer.' : 'Couldn’t reach Whop.', { definite: false });
  }
  const body = res.data?.error || res.data || {};
  const message = typeof body.message === 'string' && body.message ? body.message : `Whop answered ${res.status}.`;
  const definite = res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408;
  return new WhopApiError(message, {
    status: res.status,
    code: body.code || null,
    type: body.type || null,
    definite,
    retryAfterMs: retryAfterMs(res.headers),
  });
}

/**
 * Calls Whop. `idempotencyKey` is required for POSTs.
 * Returns the parsed body. Throws WhopApiError (or WhopUnavailableError).
 */
async function request(method, path, { body, query, idempotencyKey, mode, timeoutMs = TIMEOUT_MS, retries = MAX_RETRIES, ignoreBreaker = false } = {}) {
  const m = config.modeOf(mode || currentMode());
  const key = config.apiKey(m);
  if (!key) {
    throw new WhopApiError(`Whop ${m === 'test' ? 'sandbox' : 'live'} keys aren’t set up on the server yet.`, { definite: true, status: 503, code: 'not_configured' });
  }
  if (method !== 'GET' && !idempotencyKey) throw new Error('[Whop] An Idempotency-Key is required for every write.');
  if (!ignoreBreaker && isOpen(m)) throw new WhopUnavailableError();

  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 255);
  const versionDate = config.apiVersionDate();
  if (versionDate) headers['Api-Version-Date'] = versionDate;

  let attempt = 0;
  for (;;) {
    const started = Date.now();
    try {
      const res = await axios.request({
        method,
        url: `${config.apiBase(m)}${path}`,
        params: query,
        data: body,
        headers,
        timeout: timeoutMs,
        validateStatus: (status) => status >= 200 && status < 300,
      });
      recordSuccess(m);
      track(m, true, Date.now() - started, res.status);
      return res.data;
    } catch (raw) {
      const error = toError(raw);
      track(m, false, Date.now() - started, error.status);
      if (error.definite) {
        // Whop answered: it is up, the request was refused.
        recordSuccess(m);
        throw error;
      }
      recordFailure(m);
      if (attempt >= retries || (!ignoreBreaker && isOpen(m))) throw error;
      attempt += 1;
      const backoff = Math.min(MAX_DELAY_MS, baseDelayMs() * 2 ** (attempt - 1));
      const jitter = Math.random() * backoff * 0.3;
      await sleep(error.retryAfterMs ?? backoff + jitter);
    }
  }
}

const get = (path, options = {}) => request('GET', path, options);
const post = (path, body, options = {}) => request('POST', path, { ...options, body });

function health(mode) {
  const m = config.modeOf(mode);
  const list = recent[m].filter((r) => r.at > Date.now() - 60 * 60 * 1000);
  const failures = list.filter((r) => !r.ok).length;
  const times = list.map((r) => r.ms).sort((a, b) => a - b);
  return {
    circuit: isOpen(m) ? 'open' : breakers[m].failures > 0 ? 'degraded' : 'closed',
    consecutiveFailures: breakers[m].failures,
    openUntil: isOpen(m) ? new Date(breakers[m].openUntil).toISOString() : null,
    lastHour: {
      calls: list.length,
      failures,
      errorRate: list.length ? Math.round((failures / list.length) * 1000) / 10 : 0,
      p50Ms: times.length ? times[Math.floor(times.length / 2)] : null,
      p95Ms: times.length ? times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] : null,
    },
  };
}

/** For tests: forget breaker state and history. */
function resetForTests() {
  for (const m of ['live', 'test']) {
    breakers[m] = { failures: 0, openUntil: 0 };
    recent[m] = [];
  }
}

module.exports = { request, get, post, health, isOpen, WhopApiError, WhopUnavailableError, resetForTests };
