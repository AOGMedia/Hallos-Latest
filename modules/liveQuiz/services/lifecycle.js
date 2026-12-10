const sequelize = require('../../../config/db');
const { LiveQuizError } = require('../errors');
const { rewardPoints, pointsToMinor } = require('../rules/quizClass');
const { minorPerPoint } = require('../limits');
const money = require('./money');
const store = require('./store');
const registrations = require('./registrations');

/**
 * Status changes that move money, shared by the host's actions and staff's.
 * Each runs inside the caller's transaction with the episode row locked.
 */

/** What this quiz's rewards cost now: { points, minorPerPoint, amountMinor, currency }. */
function costOf(row, children) {
  const draft = store.toDraft(row, children);
  const points = rewardPoints(draft.rewards, draft.questions.length, draft.kind);
  const rate = minorPerPoint(row.currency);
  return { points, minorPerPoint: rate, amountMinor: pointsToMinor(points, rate), currency: row.currency };
}

/**
 * Tries to hold the rewards and open the quiz. Returns the new status:
 * 'open' when held (or nothing to hold), 'awaiting_funds' when the wallet is short,
 * plus the cost and shortfall.
 */
async function holdAndOpen(row, children, transaction) {
  const cost = costOf(row, children);
  const result = await money.hold(
    { episodeId: row.id, userId: row.host_id, title: row.title, currency: cost.currency, points: cost.points, minorPerPoint: cost.minorPerPoint, amountMinor: cost.amountMinor },
    transaction
  );
  return { status: result.held ? 'open' : 'awaiting_funds', cost, shortfallMinor: result.shortfallMinor ?? 0, balanceMinor: result.balanceMinor ?? null };
}

const CANCELLABLE = ['in_review', 'changes_requested', 'awaiting_funds', 'open'];

/**
 * Cancels, gives back any held rewards, and refunds every contestant in full
 * (wallet payments at once, card payments through the refund worker).
 * Contestants are emailed once the transaction commits.
 * Returns the reward amount given back to the host (major units).
 */
async function cancel(row, { actorId, reason, by, fromLive = false }, transaction) {
  // `fromLive`: only the room's own "nobody came back to run it" rule cancels a live quiz.
  if (!CANCELLABLE.includes(row.status) && !(fromLive && row.status === 'live')) {
    throw new LiveQuizError(409, row.status === 'draft' ? 'This quiz is still a draft. Delete it instead.' : 'This quiz can’t be cancelled now.');
  }
  const released = await money.release(row.id, { reason: `cancelled_by_${by}`, title: row.title }, transaction);
  const people = await registrations.cancelAll(row, transaction);
  await store.setStatus(row.id, 'cancelled', { cancelledAt: new Date(), cancelReason: reason || null }, transaction);
  await store.logActivity(row.id, actorId, 'cancelled', { by, reason: reason || null, released: released / 100, contestants: people.length }, transaction);
  transaction.afterCommit(() => {
    const notify = require('../notify');
    for (const person of people) {
      notify.tellContestant(person.userId, row.id, 'cancelled', { title: row.title, reason: reason || null, ...person });
    }
    if (people.some((p) => p.method === 'card')) {
      require('./refunds').processDue().catch((error) => console.error('[LiveQuiz] Refunds after cancelling failed:', error.message));
    }
  });
  return released / 100;
}

/** Runs `fn(row, children, transaction)` with the episode locked, in one transaction. */
const withLockedEpisode = (id, fn) =>
  sequelize.transaction(async (transaction) => {
    const row = await store.loadEpisode(id, { transaction, lock: true });
    const children = await store.loadChildren(row, transaction);
    return fn(row, children, transaction);
  });

/** 409 when the client's copy is out of date. `version` is optional on actions. */
function assertVersion(row, version, { required = false } = {}) {
  if (version == null && !required) return;
  if (Number(version) !== row.version) {
    throw new LiveQuizError(409, 'This quiz changed since you opened it. Reload to see the latest version.', { field: 'version' });
  }
}

module.exports = { costOf, holdAndOpen, cancel, withLockedEpisode, assertVersion, CANCELLABLE };
