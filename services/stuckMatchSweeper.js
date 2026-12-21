/**
 * Closes 1v1 lobby games that were left "active" with nobody playing.
 *
 * A game normally ends when both players finish, someone forfeits, or a player
 * stays away past the reconnect grace period. That grace timer lives in the
 * server's memory, so a restart (a deploy) in the middle of a game loses it
 * and the game stays "active" forever. The players are then blocked from every
 * new game ("You're still in a game") and their wagers stay held.
 *
 * A real game takes a few minutes, so a lobby game still active STUCK_AFTER_MS
 * after it began is abandoned: it is closed as cancelled and every player gets
 * back exactly what the ledger shows they put in. Tournament games have their
 * own sweeps.
 *
 * AI games are normally closed by the quizBots runner itself. As a last resort,
 * one still active AI_STUCK_AFTER_MS after it began is closed here too (nothing
 * is staked in an AI game, so no money moves).
 */
const sequelize = require('../config/db');
const quizWalletService = require('./quizWalletService');

const STUCK_AFTER_MS = 30 * 60 * 1000; // matches getActiveMatchForUser's resume window
const AI_STUCK_AFTER_MS = 20 * 60 * 1000; // an AI game takes 2 to 3 minutes; the runner gives up at 15
const BATCH = 50;

async function hasBotTable() {
  const [[row]] = await sequelize.query("SELECT to_regclass('quiz_bot_matches') IS NOT NULL AS ok");
  return Boolean(row && row.ok);
}

async function findStuck(now, bots) {
  // People's games after 30 minutes; AI games (when the AI tables exist) after 20.
  const isBot = 'EXISTS (SELECT 1 FROM quiz_bot_matches b WHERE b.match_id = m.id)';
  const age = bots
    ? `((NOT ${isBot} AND COALESCE(m.started_at, m.created_at) < :cutoff)
        OR (${isBot} AND COALESCE(m.started_at, m.created_at) < :aiCutoff))`
    : 'COALESCE(m.started_at, m.created_at) < :cutoff';
  const [rows] = await sequelize.query(
    `SELECT m.id FROM quiz_matches m
      WHERE m.status = 'active' AND m.match_type = 'lobby' AND ${age}
      ORDER BY m.created_at
      LIMIT ${BATCH}`,
    { replacements: { cutoff: new Date(now - STUCK_AFTER_MS), aiCutoff: new Date(now - AI_STUCK_AFTER_MS) } }
  );
  return rows.map((r) => r.id);
}

/** Closes one game and refunds its held wagers, all or nothing. Returns what it did. */
async function closeOne(matchId, bots = false) {
  return sequelize.transaction(async (t) => {
    // Claim it: if anything ended it meanwhile, this matches nothing and we stop.
    const [claimed] = await sequelize.query(
      `UPDATE quiz_matches SET status = 'cancelled', completed_at = now(), updated_at = now()
        WHERE id = :id AND status = 'active'
        RETURNING id`,
      { replacements: { id: matchId }, transaction: t }
    );
    if (!claimed.length) return { matchId, closed: false, refunds: [] };

    // An AI game: tell the AI runner it's over, so it stops and frees its place.
    if (bots) {
      await sequelize.query(
        `UPDATE quiz_bot_matches
            SET status = 'ended', end_reason = 'stuck', ended_at = now(), runner_id = NULL, lease_until = NULL
          WHERE match_id = :id AND status = 'active'`,
        { replacements: { id: matchId }, transaction: t }
      );
    }

    const [ledger] = await sequelize.query(
      `SELECT user_id, type, SUM(amount)::numeric AS total
         FROM chuta_coin_transactions
        WHERE metadata->>'matchId' = :id
          AND type IN ('match_wager', 'match_refund', 'match_win')
          AND status = 'completed'
        GROUP BY user_id, type`,
      { replacements: { id: matchId }, transaction: t }
    );

    // Money already moved out of this game: don't guess, close it and leave a note.
    if (ledger.some((r) => r.type !== 'match_wager')) {
      console.warn(`[StuckMatches] ${matchId} already had a payout or refund; closed without moving money.`);
      return { matchId, closed: true, refunds: [] };
    }

    const refunds = ledger
      .map((r) => ({ userId: Number(r.user_id), amount: Math.round(-Number(r.total) * 100) / 100 }))
      .filter((r) => r.amount > 0);

    for (const { userId, amount } of refunds) {
      await quizWalletService.recordTransaction(
        userId,
        'match_refund',
        amount,
        { matchId, description: `Refunded ${amount} from a game that never finished` },
        t
      );
    }
    return { matchId, closed: true, refunds };
  });
}

let running = false;

/** One pass. Safe from a timer: never overlaps itself and never throws. */
async function sweepStuckMatches(now = Date.now()) {
  if (running) return [];
  running = true;
  const done = [];
  try {
    const bots = await hasBotTable();
    for (const matchId of await findStuck(now, bots)) {
      try {
        const result = await closeOne(matchId, bots);
        if (result.closed) {
          done.push(result);
          const paid = result.refunds.map((r) => `${r.userId}:${r.amount}`).join(', ') || 'no wagers';
          console.log(`[StuckMatches] Closed abandoned game ${matchId} (refunded ${paid})`);
        }
      } catch (error) {
        console.error(`[StuckMatches] Couldn't close ${matchId}:`, error.message);
      }
    }
  } catch (error) {
    console.error('[StuckMatches] Sweep failed (tries again shortly):', error.message);
  } finally {
    running = false;
  }
  return done;
}

module.exports = { sweepStuckMatches, closeOne, STUCK_AFTER_MS, AI_STUCK_AFTER_MS };
