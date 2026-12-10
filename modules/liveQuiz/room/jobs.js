const sequelize = require('../../../config/db');
const { isReady } = require('../storage/ensureTables');
const { setting } = require('../settings');
const rules = require('../rules/game');
const store = require('../services/store');
const lifecycle = require('../services/lifecycle');
const data = require('./data');
const events = require('./events');
const game = require('./game');
const room = require('./room');

/**
 * The room sweep. Every few seconds it resolves round deadlines that no
 * in-process timer handled (a restart, or another server). Less often it looks
 * after the quiz as a whole:
 *   - the host dropped and no co-host is there: pause ("be right back")
 *   - nobody has run the quiz for the set time: end and pay if at least half
 *     the questions were played, otherwise cancel and refund everyone
 *   - the quiz reached the longest allowed time: end it
 *   - the host never went live: cancel and refund everyone
 * Every change re-checks its row under a lock, so two servers never act twice.
 */

const presenceInterval = () => `${rules.PRESENCE_MS / 1000} seconds`;

/** Live quizzes where neither the host nor any co-host has pinged recently. */
async function unattended() {
  return store.select(
    `SELECT e.id, e.paused_at, e.pause_reason, e.host_seen_at FROM live_quiz_episodes e
      WHERE e.status = 'live'
        AND (e.host_seen_at IS NULL OR e.host_seen_at < NOW() - CAST(:presence AS INTERVAL))
        AND NOT EXISTS (SELECT 1 FROM live_quiz_room_members m
                         WHERE m.episode_id = e.id AND m.cohost AND NOT m.removed
                           AND m.last_seen_at >= NOW() - CAST(:presence AS INTERVAL))`,
    { presence: presenceInterval() }
  );
}

async function pauseAbandoned() {
  let count = 0;
  for (const { id, paused_at: pausedAt } of await unattended()) {
    if (pausedAt) continue;
    await sequelize.transaction(async (transaction) => {
      const row = await store.loadEpisode(id, { transaction, lock: true });
      if (row.status === 'live' && !row.paused_at && (await game.pauseLocked(row, 'host_away', transaction))) count += 1;
    });
  }
  return count;
}

async function closeAbandoned() {
  const goneMs = setting('host_gone_minutes') * 60_000;
  let count = 0;
  for (const { id, host_seen_at: seen } of await unattended()) {
    if (seen && Date.now() - new Date(seen).getTime() < goneMs) continue;
    const outcome = await sequelize.transaction(async (transaction) => {
      const row = await store.loadEpisode(id, { transaction, lock: true });
      if (row.status !== 'live') return null;
      const progress = await data.progress(row.id, transaction);
      if (rules.abandonOutcome(progress.played, progress.total) === 'end') {
        await room.finishLocked(row, { reason: 'host_gone' }, transaction);
        return 'ended';
      }
      await game.closeActive(row, transaction);
      const released = await lifecycle.cancel(row, { actorId: null, reason: 'The host didn’t come back to finish the quiz.', by: 'system', fromLive: true }, transaction);
      transaction.afterCommit(() => {
        events.emit(row.id, 'cancelled', { reason: 'host_gone' });
        room.closeCallLater(row);
        require('../notify').tellHost(row.host_id, row.id, 'cancelled', { title: row.title, reason: 'You didn’t come back to finish the quiz.', refunded: released });
      });
      return 'cancelled';
    });
    if (outcome) count += 1;
  }
  return count;
}

async function endOverdue() {
  const rows = await store.select(
    "SELECT id FROM live_quiz_episodes WHERE status = 'live' AND live_at <= NOW() - make_interval(mins => :max)",
    { max: setting('live_max_minutes') }
  );
  for (const { id } of rows) {
    await sequelize.transaction(async (transaction) => {
      const row = await store.loadEpisode(id, { transaction, lock: true });
      if (row.status === 'live') await room.finishLocked(row, { reason: 'time_limit' }, transaction);
    });
  }
  return rows.length;
}

async function cancelNoShows() {
  const rows = await store.select(
    `SELECT e.id FROM live_quiz_episodes e
      WHERE e.status = 'open' AND e.starts_at <= NOW() - make_interval(mins => :late)`,
    { late: setting('no_show_minutes') }
  );
  let count = 0;
  for (const { id } of rows) {
    try {
      await sequelize.transaction(async (transaction) => {
        const row = await store.loadEpisode(id, { transaction, lock: true });
        if (row.status !== 'open') return;
        const released = await lifecycle.cancel(row, { actorId: null, reason: 'The host didn’t go live.', by: 'system' }, transaction);
        transaction.afterCommit(() => {
          events.emit(row.id, 'cancelled', { reason: 'no_show' });
          require('../notify').tellHost(row.host_id, row.id, 'cancelled', { title: row.title, reason: 'You didn’t go live in time.', refunded: released });
        });
        count += 1;
      });
    } catch (error) {
      console.error('[LiveQuiz] No-show cancel failed:', error.message);
    }
  }
  return count;
}

let tick = 0;
let running = false;

/** One sweep. Safe from a timer: never overlaps itself and never throws. */
async function sweep() {
  if (running || !isReady()) return;
  running = true;
  tick += 1;
  try {
    await game.resolveDue();
    if (tick % 5 === 0) {
      await pauseAbandoned();
      await closeAbandoned();
      await endOverdue();
      await cancelNoShows();
    }
  } catch (error) {
    console.error('[LiveQuiz] Room sweep failed:', error.message);
  } finally {
    running = false;
  }
}

/** Runs every one of the slower checks once (tests use this). */
async function sweepAll() {
  await game.resolveDue();
  return {
    paused: await pauseAbandoned(),
    closed: await closeAbandoned(),
    overdue: await endOverdue(),
    noShows: await cancelNoShows(),
  };
}

let timer = null;
function startRoomSweep(everyMs = 3000) {
  if (timer) return;
  timer = setInterval(sweep, everyMs);
  timer.unref?.();
  console.log('✅ Quiz room sweep running');
}

module.exports = { sweep, sweepAll, startRoomSweep, pauseAbandoned, closeAbandoned, endOverdue, cancelNoShows, resolveDue: game.resolveDue };
