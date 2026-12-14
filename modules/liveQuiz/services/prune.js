const sequelize = require('../../../config/db');
const { isReady } = require('../storage/ensureTables');
const { setting } = require('../settings');
const store = require('./store');

/**
 * Nightly tidy-up of finished quizzes: after `live_quiz_prune_days`, the
 * play-by-play goes (hand raises, answer attempts, who was in the room).
 *
 * Always kept: the quiz, its questions, standings (live_quiz_scores),
 * registrations, payments, refunds, prizes and payouts, and the activity
 * history. Results pages, wallets and staff views keep working.
 *
 * Small batches, one quiz per transaction, marked with pruned_at so it is
 * done once. 0 days means never. Never throws.
 */
const BATCH = 50;
const MAX_PER_RUN = 1000;

async function pruneOnce({ days = Number(setting('prune_days')) } = {}) {
  if (!isReady() || !days || days <= 0) return 0;
  let done = 0;
  while (done < MAX_PER_RUN) {
    const due = await store.select(
      `SELECT id FROM live_quiz_episodes
        WHERE status IN ('ended', 'cancelled') AND pruned_at IS NULL
          AND COALESCE(ended_at, cancelled_at, updated_at) < NOW() - make_interval(days => :days)
        ORDER BY COALESCE(ended_at, cancelled_at, updated_at)
        LIMIT :limit`,
      { days, limit: BATCH }
    );
    if (!due.length) break;
    for (const { id } of due) {
      await sequelize.transaction(async (transaction) => {
        await store.run('DELETE FROM live_quiz_hands WHERE episode_id = :id', { id }, transaction);
        await store.run('DELETE FROM live_quiz_attempts WHERE episode_id = :id', { id }, transaction);
        await store.run('DELETE FROM live_quiz_room_members WHERE episode_id = :id', { id }, transaction);
        await store.run('UPDATE live_quiz_episodes SET pruned_at = NOW() WHERE id = :id', { id }, transaction);
      });
      done += 1;
    }
    if (due.length < BATCH) break;
  }
  if (done) console.log(`[LiveQuiz] Cleared the play-by-play of ${done} finished quiz${done === 1 ? '' : 'zes'}`);
  return done;
}

async function nightly() {
  try {
    return await pruneOnce();
  } catch (error) {
    console.error('[LiveQuiz] Clean-up failed:', error.message);
    return 0;
  }
}

module.exports = { pruneOnce, nightly };
