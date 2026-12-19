/**
 * Prepares the question bank in the background: asks the AI services about a
 * few questions at a time until every active question has a saved answer.
 * New and edited questions are picked up the same way, most-used first.
 *
 * - Runs on one server at a time (a lease in quiz_bot_leases).
 * - Uses at most BACKGROUND_SHARE of each daily allowance, so live games
 *   always have room (chain.js).
 * - One request per tick; once everything is prepared it checks only every
 *   IDLE_MS.
 * - Only while "Use real AI to answer" is on. Never throws.
 */
const os = require('os');
const crypto = require('crypto');
const sequelize = require('../../../config/db');
const chain = require('./chain');
const store = require('./store');
const { askAndSave } = require('./asker');
const { createWatch } = require('./watch');
const { llmEnabled } = require('./index');

const TICK_MS = 30_000;
const IDLE_MS = 10 * 60_000;
const BATCH = 12;
const LEASE_SECONDS = 120;
const REQUEST_BUDGET_MS = 25_000;
const RUNNER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`.slice(0, 80);

const watch = createWatch({
  lanesHealth: (now) => chain.lanesHealth(now),
  notify: (key, details) => require('../../../services/staffAlertService').notify(key, details),
});

let timer = null;
let busy = false;
let restUntil = 0;
let lastRun = null;

async function claimLease() {
  const [rows] = await sequelize.query(
    `INSERT INTO quiz_bot_leases (name, runner_id, lease_until)
     VALUES ('knowledge_warmer', :me, NOW() + make_interval(secs => :secs))
     ON CONFLICT (name) DO UPDATE SET runner_id = EXCLUDED.runner_id, lease_until = EXCLUDED.lease_until
       WHERE quiz_bot_leases.runner_id = EXCLUDED.runner_id OR quiz_bot_leases.lease_until < NOW()
     RETURNING name`,
    { replacements: { me: RUNNER_ID, secs: LEASE_SECONDS } }
  );
  return rows.length > 0;
}

async function tick(now = Date.now()) {
  if (busy) return 'busy';
  busy = true;
  try {
    const enabled = llmEnabled();
    watch.check(enabled);
    if (!enabled) return 'off';
    if (now < restUntil) return 'idle';
    if (!chain.anyAvailable('background', now)) return 'no_service';
    if (!(await claimLease())) return 'other_server';

    const items = await store.pending(BATCH);
    if (!items.length) {
      restUntil = now + IDLE_MS;
      await store.markUnchanged().catch((error) => console.warn('[QuizBots] Could not mark unchanged questions:', error.message));
      lastRun = { at: new Date(now).toISOString(), result: 'all_prepared' };
      return 'all_prepared';
    }
    const result = await askAndSave(items, { purpose: 'background', deadlineAt: Date.now() + REQUEST_BUDGET_MS });
    lastRun = {
      at: new Date(now).toISOString(),
      result: result ? 'answered' : 'no_answer',
      asked: items.length,
      answered: result ? result.answers.size : 0,
      lane: result?.lane || null,
    };
    return lastRun.result;
  } catch (error) {
    console.warn('[QuizBots] Background AI preparation:', error.message);
    return 'error';
  } finally {
    busy = false;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(() => tick(), TICK_MS);
  timer.unref?.();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Wake up early, e.g. after staff turn the setting on or upload questions. */
const wake = () => (restUntil = 0);

module.exports = { start, stop, tick, wake, status: () => ({ lastRun, runnerId: RUNNER_ID }), _watch: watch };
