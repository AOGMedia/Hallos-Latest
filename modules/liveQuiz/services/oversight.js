const sequelize = require('../../../config/db');
const { LiveQuizError } = require('../errors');
const rules = require('../rules/quizClass');
const store = require('./store');

/**
 * Staff oversight of quizzes while they run: the Live now screen, ending a
 * live quiz, and cancelling one with a full refund. Payouts that didn't go
 * through are listed here too, so someone sees them.
 */

const nameOf = (r) => [r.firstname, r.lastname].filter(Boolean).join(' ') || 'Unknown';

async function liveNow() {
  store.assertReady();
  const [rows, attention, moneyCheck] = await Promise.all([
    store.select(
      `SELECT e.id, s.title, s.kind, s.cover_url, s.currency, s.host_id, e.live_at, e.starts_at, e.paused_at, e.pause_reason,
              e.host_seen_at, e.call_id, u.firstname, u.lastname,
              (SELECT COUNT(*)::int FROM live_quiz_registrations r WHERE r.episode_id = e.id AND r.status = 'confirmed') AS contestants,
              (SELECT COUNT(*)::int FROM live_quiz_room_members m WHERE m.episode_id = e.id AND NOT m.removed) AS joined,
              (SELECT COUNT(*)::int FROM live_quiz_episode_questions q WHERE q.episode_id = e.id) AS total,
              (SELECT COUNT(*)::int FROM live_quiz_rounds d WHERE d.episode_id = e.id AND d.status IN ('won', 'timed_out', 'skipped')) AS played,
              (SELECT d.status FROM live_quiz_rounds d WHERE d.episode_id = e.id AND d.status IN ('open', 'answering') LIMIT 1) AS round_status
         FROM live_quiz_episodes e
         JOIN live_quiz_shows s ON s.id = e.show_id
         LEFT JOIN "Users" u ON u.id = s.host_id
        WHERE e.status = 'live'
        ORDER BY e.live_at ASC NULLS LAST
        LIMIT 100`
    ),
    store.select(
      `SELECT st.episode_id, st.attempts, st.last_error, st.updated_at, s.title, e.ended_at
         FROM live_quiz_settlements st
         JOIN live_quiz_episodes e ON e.id = st.episode_id
         JOIN live_quiz_shows s ON s.id = e.show_id
        WHERE st.status = 'failed'
        ORDER BY st.updated_at DESC LIMIT 50`
    ),
    // The latest daily money check; never lets Live now fail.
    require('./moneyCheck').latest().catch(() => null),
  ]);

  const video = require('../room/video');
  const counts = await Promise.all(
    rows.map((r) => (r.call_id && video.isConfigured() ? video.watching(r.call_id).catch(() => null) : Promise.resolve(null)))
  );

  return {
    live: rows.map((r, i) => ({
      id: r.id,
      title: r.title,
      kind: r.kind,
      coverUrl: r.cover_url,
      currency: r.currency,
      host: { id: r.host_id, name: nameOf(r) },
      liveAt: r.live_at,
      startsAt: r.starts_at,
      paused: r.paused_at ? { since: r.paused_at, reason: r.pause_reason } : null,
      hostSeenAt: r.host_seen_at,
      contestants: r.contestants,
      joined: r.joined,
      watching: counts[i],
      progress: { played: r.played, total: r.total },
      questionOpen: Boolean(r.round_status),
    })),
    payoutsNeedingAttention: attention.map((a) => ({
      id: a.episode_id,
      title: a.title,
      endedAt: a.ended_at,
      attempts: a.attempts,
      error: a.last_error,
      lastTriedAt: a.updated_at,
    })),
    moneyCheck,
    serverTime: new Date().toISOString(),
  };
}

const lockedLive = (id, transaction) =>
  store.loadEpisode(id, { transaction, lock: true }).then((row) => {
    if (row.status !== 'live') throw new LiveQuizError(409, row.status === 'ended' ? 'This quiz has already ended.' : 'This quiz isn’t live.');
    return row;
  });

/** Ends a live quiz now. It's paid out by the standings, as if the host ended it. */
async function endLive(staff, id) {
  store.assertReady();
  await sequelize.transaction(async (transaction) => {
    const row = await lockedLive(id, transaction);
    await require('../room/room').finishLocked(row, { reason: 'staff', actorId: staff.id }, transaction);
  });
  return require('./review').detail(id);
}

/** Calls off a live quiz: rewards back to the host, every entry fee refunded in full. */
async function cancelLive(staff, id, { reason } = {}) {
  store.assertReady();
  const cleanReason = rules.cleanReason(reason);
  const { row, released } = await sequelize.transaction(async (transaction) => {
    const locked = await lockedLive(id, transaction);
    await require('../room/game').closeActive(locked, transaction);
    const amount = await require('./lifecycle').cancel(locked, { actorId: staff.id, reason: cleanReason, by: 'staff', fromLive: true }, transaction);
    return { row: locked, released: amount };
  });
  require('../room/events').emit(row.id, 'cancelled', { reason: 'staff' });
  require('../room/room').closeCallLater(row);
  require('../notify').tellHost(row.host_id, row.id, 'cancelled', { title: row.title, reason: cleanReason, refunded: released, currency: row.currency });
  return require('./review').detail(id);
}

module.exports = { liveNow, endLive, cancelLive };
