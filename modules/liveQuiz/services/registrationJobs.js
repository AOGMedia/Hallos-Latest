const store = require('./store');
const checkout = require('./checkout');
const registrations = require('./registrations');
const refunds = require('./refunds');

/**
 * Registration jobs, run by the sweeper every minute. Each step claims its rows
 * with a single UPDATE ... RETURNING, so two servers never email or charge
 * anyone twice.
 */

/**
 * Reminder emails: one the day before (sent 2 to 24 hours ahead), one shortly
 * before (15 minutes ahead). Skipped for people who registered just now.
 */
async function sendReminders() {
  const notify = require('../notify');
  const due = (column, window, settled) =>
    store.select(
      `UPDATE live_quiz_registrations r SET ${column} = NOW()
         FROM live_quiz_episodes e JOIN live_quiz_shows s ON s.id = e.show_id
        WHERE r.episode_id = e.id AND r.status = 'confirmed' AND r.${column} IS NULL AND e.status = 'open'
          AND ${window} AND r.confirmed_at < NOW() - INTERVAL '${settled}'
        RETURNING r.user_id, e.id, s.title, e.starts_at`
    );
  const day = await due('reminded_day_at', "e.starts_at > NOW() + INTERVAL '2 hours' AND e.starts_at <= NOW() + INTERVAL '24 hours'", '2 hours');
  const soon = await due('reminded_soon_at', "e.starts_at > NOW() AND e.starts_at <= NOW() + INTERVAL '15 minutes'", '30 minutes');
  for (const r of day) notify.tellContestant(r.user_id, r.id, 'reminder_day', { title: r.title, startsAt: r.starts_at });
  for (const r of soon) notify.tellContestant(r.user_id, r.id, 'reminder_soon', { title: r.title, startsAt: r.starts_at });
  return day.length + soon.length;
}

/**
 * Card payments still waiting 10 minutes after checkout opened: ask the
 * gateway, in case the webhook never arrived. Gives up after a day (the
 * checkout has expired by then).
 */
async function checkWaitingPayments() {
  const waiting = await store.select(
    `UPDATE live_quiz_payments SET next_attempt_at = NOW() + INTERVAL '15 minutes'
      WHERE id IN (
        SELECT id FROM live_quiz_payments
         WHERE method = 'card' AND status = 'initiated' AND reference NOT LIKE 'LQS-%'
           AND created_at < NOW() - INTERVAL '10 minutes' AND created_at > NOW() - INTERVAL '1 day'
           AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
         ORDER BY created_at LIMIT 20
         FOR UPDATE SKIP LOCKED)
      RETURNING id, gateway, reference, user_id`
  );
  for (const p of waiting) {
    try {
      await registrations.settleCard(await checkout.verify({ gateway: p.gateway, reference: p.reference, userId: p.user_id }));
    } catch (error) {
      console.error(`[LiveQuiz] Checking payment ${p.id} failed:`, error.message);
    }
  }
  await store.run(
    "UPDATE live_quiz_payments SET status = 'abandoned' WHERE method = 'card' AND status = 'initiated' AND created_at <= NOW() - INTERVAL '1 day'"
  );
  return waiting.length;
}

/** All registration jobs, each isolated so one failing never stops the others. */
async function runAll() {
  for (const [name, job] of [
    ['reminders', sendReminders],
    ['waiting payments', checkWaitingPayments],
    ['refunds', refunds.processDue],
  ]) {
    try {
      await job();
    } catch (error) {
      console.error(`[LiveQuiz] Registration job "${name}" failed:`, error.message);
    }
  }
}

module.exports = { sendReminders, checkWaitingPayments, runAll };
