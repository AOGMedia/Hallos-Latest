const sequelize = require('../../../config/db');

/**
 * Requests sent per lane today (UTC), shared by every server through
 * quiz_bot_provider_usage. Each server counts its own requests the moment it
 * sends them, and re-reads the shared totals every REFRESH_MS, so several
 * servers together stay inside a free allowance.
 *
 * The database is a helper, not a requirement: if a write fails, the local
 * count still holds this server back.
 */
const REFRESH_MS = 60_000;

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

let day = null;
let counts = new Map(); // lane → requests today
let refreshedAt = 0;
let refreshing = null;

function rollOver(now) {
  const d = dayOf(now);
  if (d !== day) {
    day = d;
    counts = new Map();
    refreshedAt = 0;
  }
}

async function refresh(now = Date.now()) {
  rollOver(now);
  if (now - refreshedAt < REFRESH_MS) return;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const [rows] = await sequelize.query('SELECT lane, requests FROM quiz_bot_provider_usage WHERE day = :day', { replacements: { day } });
      for (const row of rows) counts.set(row.lane, Math.max(counts.get(row.lane) || 0, Number(row.requests) || 0));
    } catch (error) {
      console.warn('[QuizBots] Could not read AI usage; counting locally:', error.message);
    } finally {
      refreshedAt = now;
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Requests sent on this lane today. */
function used(laneId, now = Date.now()) {
  rollOver(now);
  return counts.get(laneId) || 0;
}

/** Count a request before it is sent, so concurrent callers see it at once. */
function reserve(laneId, now = Date.now()) {
  rollOver(now);
  counts.set(laneId, (counts.get(laneId) || 0) + 1);
}

/** Record how a request went, in the shared table. Never throws. */
async function record(laneId, outcome, now = Date.now()) {
  const column = { ok: 'ok', rate_limited: 'rate_limited' }[outcome] || 'failed';
  try {
    await sequelize.query(
      `INSERT INTO quiz_bot_provider_usage (day, lane, requests, ${column}) VALUES (:day, :lane, 1, 1)
       ON CONFLICT (day, lane) DO UPDATE SET requests = quiz_bot_provider_usage.requests + 1,
         ${column} = quiz_bot_provider_usage.${column} + 1`,
      { replacements: { day: dayOf(now), lane: laneId } }
    );
  } catch (error) {
    console.warn('[QuizBots] Could not save AI usage:', error.message);
  }
}

/** Today's shared totals per lane, for the health view. */
async function today(now = Date.now()) {
  try {
    const [rows] = await sequelize.query(
      'SELECT lane, requests, ok, failed, rate_limited FROM quiz_bot_provider_usage WHERE day = :day',
      { replacements: { day: dayOf(now) } }
    );
    return new Map(rows.map((r) => [r.lane, { requests: +r.requests, ok: +r.ok, failed: +r.failed, rateLimited: +r.rate_limited }]));
  } catch {
    return new Map();
  }
}

const _reset = () => {
  day = null;
  counts = new Map();
  refreshedAt = 0;
};

module.exports = { refresh, used, reserve, record, today, dayOf, _reset };
