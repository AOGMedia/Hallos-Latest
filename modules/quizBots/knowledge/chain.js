/**
 * Asks the AI services, one lane at a time, until one answers.
 *
 * Each lane remembers how it has been doing on this server:
 *   - busy (429):          rests for Retry-After, or 1, 2, 4... up to 10 minutes
 *   - used up for today:   rests until just after midnight UTC
 *   - wrong key:           rests 6 hours (staff see it in the health view)
 *   - model gone:          rests 24 hours (set *_MODELS to replace it)
 *   - refused our options: drops them and tries again at once
 *   - errors and timeouts: three in a row rest it for a few minutes
 * and never goes past its own daily cap or per-minute pace.
 *
 * Background work only uses part of each daily cap (BACKGROUND_SHARE), so live
 * games still have room. Nothing here throws: no answer is simply `null`, and
 * AI players then play from their built-in brain.
 */
const { allLanes } = require('./lanes');
const { callLane } = require('./client');
const { buildMessages, parseReply } = require('./prompt');
const usage = require('./usage');

const BACKGROUND_SHARE = 0.7;
const MIN_ATTEMPT_MS = 500;
const ATTEMPT_MAX_MS = 9000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const states = new Map(); // lane id → state

function stateOf(id) {
  let s = states.get(id);
  if (!s) {
    s = { restUntil: 0, reason: null, failures: 0, strikes: 0, sent: [], noExtra: false, lastError: null, lastOkAt: null };
    states.set(id, s);
  }
  return s;
}

function nextUtcMidnight(now) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 5);
}

const capFor = (lane, purpose) => (purpose === 'background' ? Math.floor(lane.perDay * BACKGROUND_SHARE) : lane.perDay);

/** Why a lane can't take a request right now, or null if it can. */
function blockedReason(lane, purpose, now) {
  if (!lane.configured) return 'no_key';
  const s = stateOf(lane.id);
  if (s.restUntil > now) return s.reason || 'resting';
  if (usage.used(lane.id, now) >= capFor(lane, purpose)) return 'full_today';
  s.sent = s.sent.filter((t) => now - t < MINUTE);
  if (s.sent.length >= lane.perMinute) return 'pacing';
  return null;
}

function rest(s, reason, ms, now) {
  s.reason = reason;
  s.restUntil = Math.max(s.restUntil, now + ms);
}

function learn(lane, error, now) {
  const s = stateOf(lane.id);
  s.lastError = { kind: error.kind || 'unknown', message: String(error.message || '').slice(0, 200), at: now };
  switch (error.kind) {
    case 'rate_limited':
      s.strikes += 1;
      rest(s, 'busy', error.retryAfterMs ?? Math.min(10 * MINUTE, MINUTE * 2 ** (s.strikes - 1)), now);
      break;
    case 'used_up':
      rest(s, 'used_up', nextUtcMidnight(now) - now, now);
      break;
    case 'auth':
      rest(s, 'wrong_key', 6 * HOUR, now);
      break;
    case 'bad_model':
      rest(s, 'model_gone', 24 * HOUR, now);
      break;
    case 'bad_request':
    case 'bad_option':
      rest(s, 'refused', 30 * MINUTE, now);
      break;
    default: // server, timeout, bad_reply
      s.failures += 1;
      if (s.failures >= 3) rest(s, 'failing', 2 * MINUTE * Math.min(s.failures - 2, 5), now);
  }
}

/**
 * @param questions  [{ questionText, options }] (no answers)
 * @param options    { deadlineAt, purpose: 'live' | 'background', now }
 * @returns { lane, answers: Map index → { answer, confidence } } or null
 */
async function ask(questions, { deadlineAt, purpose = 'live', now = Date.now } = {}) {
  if (!questions.length) return null;
  await usage.refresh(now());
  const messages = buildMessages(questions);

  for (const lane of allLanes()) {
    if (blockedReason(lane, purpose, now())) continue;
    const s = stateOf(lane.id);

    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = deadlineAt - now();
      if (remaining < MIN_ATTEMPT_MS) return null;
      const withExtra = Boolean(lane.extra) && !s.noExtra;
      usage.reserve(lane.id, now());
      s.sent.push(now());
      try {
        const text = await callLane(lane, messages, { timeoutMs: Math.min(remaining, ATTEMPT_MAX_MS), withExtra });
        const answers = parseReply(text, questions);
        if (!answers || answers.size === 0) {
          const err = new Error('The reply had no usable answers');
          err.kind = 'bad_reply';
          throw err;
        }
        usage.record(lane.id, 'ok');
        s.failures = 0;
        s.strikes = 0;
        s.lastOkAt = now();
        return { lane: lane.id, answers };
      } catch (error) {
        usage.record(lane.id, error.kind === 'rate_limited' || error.kind === 'used_up' ? 'rate_limited' : 'failed');
        if (error.kind === 'bad_option' && withExtra) {
          s.noExtra = true; // this model doesn't take our extra options: ask again without them
          continue;
        }
        learn(lane, error, now());
        break;
      }
    }
  }
  return null;
}

/** Whether any lane could take a request now. */
function anyAvailable(purpose = 'live', now = Date.now()) {
  return allLanes().some((lane) => !blockedReason(lane, purpose, now));
}

/** How every lane is doing, for the health view. Plain words, no secrets. */
function lanesHealth(now = Date.now()) {
  return allLanes().map((lane) => {
    const s = stateOf(lane.id);
    const reason = blockedReason(lane, 'live', now);
    return {
      id: lane.id,
      provider: lane.label,
      model: lane.model,
      state: reason === null || reason === 'pacing' ? 'ready' : reason,
      restingUntil: s.restUntil > now ? new Date(s.restUntil).toISOString() : null,
      usedToday: usage.used(lane.id, now),
      dailyCap: lane.perDay,
      lastOkAt: s.lastOkAt ? new Date(s.lastOkAt).toISOString() : null,
      lastError: s.lastError ? { ...s.lastError, at: new Date(s.lastError.at).toISOString() } : null,
    };
  });
}

const _reset = () => states.clear();

module.exports = { ask, anyAvailable, lanesHealth, blockedReason, learn, BACKGROUND_SHARE, _reset };
