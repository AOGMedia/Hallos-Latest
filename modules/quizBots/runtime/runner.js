const os = require('os');
const crypto = require('crypto');
const sequelize = require('../../../config/db');
const accounts = require('../services/accounts');
const { MatchActor } = require('./actor');

/**
 * Runs every AI game this server is playing.
 *
 * Leases: each game is claimed by one server at a time (quiz_bot_matches.runner_id
 * and lease_until). The sweep renews this server's leases every few seconds and
 * picks up games whose lease ran out: after a restart, or if another server
 * stopped. Two servers can never play the same AI side at once.
 *
 * Events: the AI players are registered with websocketManager as server-side
 * players, so they receive exactly the events a person's app would
 * (opponent_progress when the player answers, match_ended at the end) and act
 * on them at once. The sweep covers anything an event can't (forfeits, answers
 * recorded on another server).
 */

const RUNNER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`.slice(0, 80);
const SWEEP_MS = 3000;
const LEASE_SECONDS = 20;

const actors = new Map(); // matchId → MatchActor
const byHuman = new Map(); // player's user id → matchId (a player has one game at a time)
let sweeping = false;
let sweepTimer = null;

function forget(actor) {
  if (actors.get(actor.matchId) === actor) actors.delete(actor.matchId);
  if (byHuman.get(actor.humanUserId) === actor.matchId) byHuman.delete(actor.humanUserId);
}

async function startActor(matchId) {
  if (actors.has(matchId)) return actors.get(matchId);
  const actor = new MatchActor(matchId, { onFinished: forget });
  actors.set(matchId, actor);
  try {
    const playable = await actor.load();
    if (!playable) {
      forget(actor);
      return null;
    }
    byHuman.set(actor.humanUserId, matchId);
    actor.schedule();
    return actor;
  } catch (error) {
    forget(actor);
    throw error;
  }
}

/** Claims and starts one game now (called right after a game is created). */
async function adopt(matchId) {
  const [rows] = await sequelize.query(
    `UPDATE quiz_bot_matches
        SET runner_id = :me, lease_until = now() + make_interval(secs => :lease)
      WHERE match_id = :id AND status = 'active'
        AND (runner_id = :me OR lease_until IS NULL OR lease_until < now())
      RETURNING match_id`,
    { replacements: { me: RUNNER_ID, lease: LEASE_SECONDS, id: matchId } }
  );
  if (rows.length) await startActor(matchId);
}

async function sweep() {
  if (sweeping) return;
  sweeping = true;
  try {
    // Renew ours and take over any whose server stopped renewing.
    const [rows] = await sequelize.query(
      `UPDATE quiz_bot_matches
          SET runner_id = :me, lease_until = now() + make_interval(secs => :lease)
        WHERE status = 'active'
          AND (runner_id = :me OR lease_until IS NULL OR lease_until < now())
        RETURNING match_id`,
      { replacements: { me: RUNNER_ID, lease: LEASE_SECONDS } }
    );
    const claimed = new Set(rows.map((r) => r.match_id));

    for (const [matchId, actor] of actors) {
      if (!claimed.has(matchId)) {
        actor.stop(); // another server has it now
        forget(actor);
      }
    }
    for (const matchId of claimed) {
      if (!actors.has(matchId)) {
        await startActor(matchId).catch((e) => console.error(`[QuizBots] Couldn't pick up ${matchId}:`, e.message));
      }
    }

    // One read for every game's status, instead of one per game.
    const statusById = new Map();
    const ids = [...actors.keys()];
    if (ids.length) {
      const [statusRows] = await sequelize.query('SELECT id, status FROM quiz_matches WHERE id IN (:ids)', { replacements: { ids } });
      for (const r of statusRows) statusById.set(r.id, r.status);
    }

    const now = Date.now();
    await Promise.all([...actors.values()].map((actor) =>
      actor.tick(now, statusById.has(actor.matchId) ? statusById.get(actor.matchId) : null)
        .catch((e) => console.error(`[QuizBots] Check of ${actor.matchId} failed:`, e.message))
    ));
  } catch (error) {
    console.error('[QuizBots] Sweep failed (tries again shortly):', error.message);
  } finally {
    sweeping = false;
  }
}

/** An event for an AI player, sent the same way a person's app would receive it. */
function onServerPlayerEvent(botUserId, event, payload) {
  if (!payload) return;
  if (event === 'opponent_progress') {
    const matchId = byHuman.get(Number(payload.userId));
    const actor = matchId && actors.get(matchId);
    // Only this game's questions: progress from another game is never taken for this one.
    const ours = !payload.questionId || !actor?.questionIds || actor.questionIds.includes(payload.questionId);
    if (actor && ours && actor.botUserId === Number(botUserId)) actor.onPlayerAnswered(Number(payload.answersCount));
    return;
  }
  if (event === 'match_ended') {
    // Newer servers say which game ended; never end a different game of the same player.
    if (payload.matchId) {
      const actor = actors.get(payload.matchId);
      if (actor && actor.botUserId === Number(botUserId)) actor.onEnded().catch(() => {});
      return;
    }
    for (const userId of [payload.player1UserId, payload.player2UserId]) {
      const matchId = byHuman.get(Number(userId));
      const actor = matchId && actors.get(matchId);
      if (actor && actor.botUserId === Number(botUserId)) actor.onEnded().catch(() => {});
    }
  }
  // Anything else (challenges, chat) means nothing to an AI player and is dropped.
}

/** Hooks the AI players into websocketManager. Without the hook, the sweep alone keeps games going. */
function registerServerPlayers() {
  const websocketManager = require('../../../services/websocketManager');
  if (typeof websocketManager.registerServerPlayer !== 'function') {
    console.warn('[QuizBots] websocketManager has no server-side players; AI players follow the player through the sweep only.');
    return;
  }
  for (const userId of accounts.botUserIds()) {
    websocketManager.registerServerPlayer(userId, (event, payload) => {
      try {
        onServerPlayerEvent(userId, event, payload);
      } catch (error) {
        console.error('[QuizBots] Event handling failed:', error.message);
      }
    });
  }
}

function start() {
  registerServerPlayers();
  if (sweepTimer) return;
  sweepTimer = setInterval(sweep, SWEEP_MS);
  sweepTimer.unref?.();
  sweep();
}

function stopAll() {
  clearInterval(sweepTimer);
  sweepTimer = null;
  for (const actor of actors.values()) actor.stop();
  actors.clear();
  byHuman.clear();
}

module.exports = {
  start,
  stopAll,
  adopt,
  sweep,
  onServerPlayerEvent,
  stats: () => ({ runnerId: RUNNER_ID, playing: actors.size }),
  RUNNER_ID,
};
