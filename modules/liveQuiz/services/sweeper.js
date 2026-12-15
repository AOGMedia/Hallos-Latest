const sequelize = require('../../../config/db');
const { isReady } = require('../storage/ensureTables');
const { setting } = require('../settings');
const notify = require('../notify');
const store = require('./store');

/**
 * Runs every minute. Cancels quizzes that ran out of time:
 *   approved, rewards never paid, and the payment deadline has passed
 *   still in review or waiting for changes when they were due to start
 * Neither holds any money, so nothing needs giving back. Each quiz is cancelled
 * in its own small UPDATE ... RETURNING, so a second server running the same
 * sweep can never cancel (or email about) a quiz twice.
 */
const RULES = [
  {
    status: "e.status = 'awaiting_funds'",
    due: "e.starts_at <= NOW() + make_interval(hours => :fundHours)",
    reason: 'The rewards weren’t paid in time.',
    action: 'auto_cancelled_unfunded',
  },
  {
    status: "e.status IN ('in_review', 'changes_requested')",
    due: 'e.starts_at <= NOW()',
    reason: 'The start time passed before the quiz was approved.',
    action: 'auto_cancelled_unapproved',
  },
];

async function sweepOnce() {
  if (!isReady()) return 0;
  let cancelled = 0;
  for (const rule of RULES) {
    const rows = await sequelize.transaction(async (transaction) => {
      const done = await store.select(
        `UPDATE live_quiz_episodes e
            SET status = 'cancelled', cancelled_at = NOW(), cancel_reason = :reason, version = version + 1, updated_at = NOW()
           FROM live_quiz_shows s
          WHERE s.id = e.show_id AND ${rule.status} AND e.starts_at IS NOT NULL AND ${rule.due}
          RETURNING e.id, s.host_id, s.title`,
        { reason: rule.reason, fundHours: setting('fund_deadline_hours') },
        transaction
      );
      for (const row of done) {
        await store.logActivity(row.id, null, rule.action, { reason: rule.reason }, transaction);
      }
      return done;
    });
    for (const row of rows) {
      notify.tellHost(row.host_id, row.id, 'cancelled', { title: row.title, reason: rule.reason, refunded: 0 });
    }
    cancelled += rows.length;
  }
  if (cancelled) console.log(`[LiveQuiz] Sweeper cancelled ${cancelled} quiz class${cancelled === 1 ? '' : 'es'}`);
  return cancelled;
}

let running = false;
/** Safe to call from a timer: never overlaps itself and never throws. */
async function sweep() {
  if (running) return;
  running = true;
  try {
    await sweepOnce();
  } catch (error) {
    console.error('[LiveQuiz] Sweeper failed:', error.message);
  }
  try {
    if (isReady()) await require('./registrationJobs').runAll();
  } catch (error) {
    console.error('[LiveQuiz] Registration jobs failed:', error.message);
  }
  try {
    // Ended quizzes whose payout hasn't gone through yet.
    if (isReady()) await require('./payouts').settleDue();
  } catch (error) {
    console.error('[LiveQuiz] Payout sweep failed:', error.message);
  }
  try {
    // Saved recordings still copying to our storage (after a restart or a failed try).
    if (isReady()) await require('../room/recording').saveDue();
  } catch (error) {
    console.error('[LiveQuiz] Recording copies failed:', error.message);
  } finally {
    running = false;
  }
}

/** Starts the minute timer (call once, after the server is listening). */
function startSweeper() {
  const cron = require('node-cron');
  cron.schedule('* * * * *', sweep);
  // The money check, daily at 03:15 (read-only; see services/moneyCheck.js).
  cron.schedule('15 3 * * *', () => require('./moneyCheck').daily());
  // Clears the play-by-play of long-finished quizzes, nightly at 04:30 (see services/prune.js).
  cron.schedule('30 4 * * *', () => require('./prune').nightly());
  console.log('✅ Quiz class sweeper scheduled');
}

module.exports = { sweep, sweepOnce, startSweeper, RULES };
