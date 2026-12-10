const store = require('./store');
const checkout = require('./checkout');
const { LiveQuizError } = require('../errors');

/**
 * Card refunds for quiz class registrations, sent back through the gateway
 * that took the money. Runs from the sweeper every minute.
 *
 *   refund_pending  not sent yet (or the gateway didn't answer): send it
 *   refund_sent     the gateway accepted it and is still processing: check it
 *   refunded        done
 *   refund_failed   the gateway refused it too many times: staff can retry
 *
 * Each payment is claimed with a single UPDATE (pushing next_attempt_at
 * forward) before anything is sent, so two servers never work on the same
 * refund at the same time. Retries are safe: Stripe calls use an idempotency
 * key and Paystack is asked whether the payment was already reversed.
 */
const MAX_DEFINITE_FAILURES = 5;
const BATCH = 20;
const select = store.select;

const NOTES = {
  cancelled: 'Quiz class cancelled',
  duplicate: 'Already registered for this quiz class',
  not_available: 'Quiz class place no longer available',
  amount_mismatch: 'Payment did not match the entry fee',
};

async function claimDue() {
  return select(
    `UPDATE live_quiz_payments SET next_attempt_at = NOW() + INTERVAL '5 minutes'
      WHERE id IN (
        SELECT id FROM live_quiz_payments
         WHERE status IN ('refund_pending', 'refund_sent') AND next_attempt_at <= NOW()
         ORDER BY next_attempt_at LIMIT ${BATCH}
         FOR UPDATE SKIP LOCKED)
      RETURNING *`
  );
}

const update = (id, fields) => {
  const sets = Object.keys(fields).map((k) => `${k} = :${k}`);
  return store.run(`UPDATE live_quiz_payments SET ${sets.join(', ')} WHERE id = :id`, { id, ...fields });
};

const minutesFromNow = (minutes) => new Date(Date.now() + minutes * 60_000);

async function markRefunded(payment) {
  await update(payment.id, { status: 'refunded', refunded_at: new Date(), next_attempt_at: null, last_error: null });
  require('../notify').tellContestant(payment.user_id, payment.episode_id, 'refunded', {
    amount: Number(payment.amount_minor) / 100,
    currency: payment.currency,
  });
}

/** One refund step for one claimed payment. Never throws. */
async function advance(payment) {
  try {
    if (payment.status === 'refund_pending') {
      const sent = await checkout.refund({
        gateway: payment.gateway,
        reference: payment.reference,
        idempotencyKey: `lq-${payment.id}`,
        isTest: payment.is_test,
        note: NOTES[payment.refund_reason] || 'Quiz class refund',
      });
      const outcome = checkout.outcomeOf(sent.status);
      if (outcome === 'done') return markRefunded(payment);
      if (outcome === 'failed') return failDefinite(payment, `The gateway reported the refund as ${sent.status}.`);
      return update(payment.id, { status: 'refund_sent', refund_id: sent.id, next_attempt_at: minutesFromNow(30), last_error: null });
    }
    // refund_sent: ask how it is going.
    if (!payment.refund_id) return update(payment.id, { status: 'refund_pending', next_attempt_at: minutesFromNow(10) });
    const status = await checkout.refundStatus({ gateway: payment.gateway, refundId: payment.refund_id, isTest: payment.is_test });
    const outcome = checkout.outcomeOf(status);
    if (outcome === 'done') return markRefunded(payment);
    if (outcome === 'failed') return failDefinite(payment, `The gateway reported the refund as ${status}.`);
    return update(payment.id, { next_attempt_at: minutesFromNow(60) });
  } catch (error) {
    if (checkout.isDefiniteRefusal(error)) return failDefinite(payment, error.message);
    // No answer: the money may or may not have moved. Try again later (safe, see above).
    console.error(`[LiveQuiz] Refund ${payment.id} got no answer:`, error.message);
    return update(payment.id, { next_attempt_at: minutesFromNow(10), last_error: String(error.message).slice(0, 500) }).catch(() => {});
  }
}

async function failDefinite(payment, message) {
  const attempts = Number(payment.refund_attempts) + 1;
  const giveUp = attempts >= MAX_DEFINITE_FAILURES;
  console.error(`[LiveQuiz] Refund ${payment.id} refused (attempt ${attempts}):`, message);
  await update(payment.id, {
    status: giveUp ? 'refund_failed' : 'refund_pending',
    refund_attempts: attempts,
    next_attempt_at: giveUp ? null : minutesFromNow(30 * attempts),
    last_error: String(message).slice(0, 500),
  });
}

/** Sends or checks the refunds that are due. Returns how many it looked at. */
async function processDue() {
  const due = await claimDue();
  for (const payment of due) await advance(payment);
  return due.length;
}

/** Staff: try a refused refund again. */
async function retry(paymentId) {
  store.assertReady();
  if (!require('./taxonomy').isUuid(paymentId)) throw new LiveQuizError(404, 'That payment doesn’t exist.');
  const [row] = await select(
    `UPDATE live_quiz_payments SET status = 'refund_pending', refund_attempts = 0, next_attempt_at = NOW(), last_error = NULL
      WHERE id = :paymentId AND status = 'refund_failed' RETURNING id`,
    { paymentId }
  );
  if (!row) throw new LiveQuizError(409, 'Only refused refunds can be tried again.');
  return { id: row.id };
}

/** Refunds for the staff page: everything not yet settled, plus recent ones. */
async function listForEpisode(episodeId) {
  const rows = await select(
    `SELECT p.id, p.user_id, p.method, p.gateway, p.amount_minor, p.currency, p.status, p.refund_reason, p.last_error,
            p.refunded_at, p.is_test, u.firstname, u.lastname
       FROM live_quiz_payments p JOIN "Users" u ON u.id = p.user_id
      WHERE p.episode_id = :episodeId AND p.status IN ('refund_pending', 'refund_sent', 'refund_failed', 'refunded')
      ORDER BY p.created_at`,
    { episodeId }
  );
  return rows.map((r) => ({
    id: r.id,
    name: [r.firstname, r.lastname].filter(Boolean).join(' ') || 'Hallos user',
    method: r.method,
    gateway: r.gateway,
    amount: Number(r.amount_minor) / 100,
    currency: r.currency,
    status: r.status,
    reason: r.refund_reason,
    error: r.status === 'refund_failed' ? r.last_error : null,
    refundedAt: r.refunded_at,
    isTest: r.is_test,
  }));
}

module.exports = { processDue, advance, retry, listForEpisode, MAX_DEFINITE_FAILURES };
