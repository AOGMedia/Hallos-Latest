/**
 * The staff view of AI players: are they on, can they reach the AI services,
 * how much of the question bank is prepared, and how often does each AI
 * player win (so staff can see the levels feel fair).
 *
 * Read-only, no secrets: keys are reported only as "set" or "not set".
 */
const sequelize = require('../../../config/db');
const settings = require('../settings');
const chain = require('../knowledge/chain');
const usage = require('../knowledge/usage');
const store = require('../knowledge/store');
const warmer = require('../knowledge/warmer');
const runner = require('../runtime/runner');
const refusals = require('./refusals');
const { llmEnabled } = require('../knowledge');
const { PERSONAS, LEVEL_LABELS } = require('../personas/roster');

async function gamesLast7Days() {
  const [rows] = await sequelize.query(
    `SELECT b.persona_key AS persona, COUNT(*)::int AS games,
            COUNT(*) FILTER (WHERE m.winner_id = b.bot_user_id)::int AS "aiWins",
            COUNT(*) FILTER (WHERE m.winner_id = b.human_user_id)::int AS "playerWins",
            COUNT(*) FILTER (WHERE b.end_reason = 'player_left')::int AS "playerLeft"
       FROM quiz_bot_matches b
       JOIN quiz_matches m ON m.id = b.match_id
      WHERE b.status = 'ended' AND b.created_at > NOW() - INTERVAL '7 days'
      GROUP BY b.persona_key`
  );
  const byKey = new Map(rows.map((r) => [r.persona, r]));
  return PERSONAS.map((p) => {
    const r = byKey.get(p.key) || { games: 0, aiWins: 0, playerWins: 0, playerLeft: 0 };
    return {
      key: p.key,
      nickname: p.name,
      avatarUrl: p.avatarUrl,
      level: LEVEL_LABELS[p.level] || p.level,
      games: r.games,
      aiWins: r.aiWins,
      playerWins: r.playerWins,
      draws: Math.max(0, r.games - r.aiWins - r.playerWins),
      playerLeft: r.playerLeft,
      playerWinRate: r.games ? Math.round((r.playerWins / r.games) * 100) : null,
    };
  });
}

const DAYS = 7;
const dayKey = (date) => date.toISOString().slice(0, 10);

/**
 * How the AI games of each of the last 7 days ended (by the day they started).
 * Ending badly: the player went quiet, the AI got stuck, or it ran too long.
 * A forfeit is the player's own choice; everything else finished normally.
 */
async function outcomesByDay(now = new Date()) {
  const [rows] = await sequelize.query(
    `SELECT to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE b.end_reason = 'player_left')::int AS "playerLeft",
            COUNT(*) FILTER (WHERE b.end_reason = 'ai_stalled')::int AS "aiStalled",
            COUNT(*) FILTER (WHERE b.end_reason = 'too_long')::int AS "tooLong",
            COUNT(*) FILTER (WHERE b.end_reason NOT IN ('player_left', 'ai_stalled', 'too_long')
                               AND m.participants @> '[{"status":"forfeited"}]'::jsonb)::int AS forfeited
       FROM quiz_bot_matches b
       JOIN quiz_matches m ON m.id = b.match_id
      WHERE b.status = 'ended' AND b.created_at >= :from
      GROUP BY 1`,
    { replacements: { from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (DAYS - 1))) } }
  );
  const byDay = new Map(rows.map((r) => [r.day, r]));
  // Every day is listed, games or not, so the chart has no gaps.
  return Array.from({ length: DAYS }, (_, i) => {
    const date = dayKey(new Date(now.getTime() - (DAYS - 1 - i) * 86400000));
    const r = byDay.get(date) || { total: 0, playerLeft: 0, aiStalled: 0, tooLong: 0, forfeited: 0 };
    const { playerLeft, aiStalled, tooLong, forfeited } = r;
    return { date, finished: Math.max(0, r.total - playerLeft - aiStalled - tooLong - forfeited), playerLeft, aiStalled, tooLong, forfeited };
  });
}

const safe = (promise, fallback) => promise.catch((error) => {
  console.warn('[QuizBots] Health view:', error.message);
  return fallback;
});

async function health() {
  const now = Date.now();
  await usage.refresh(now);
  const [shared, bank, games, outcomes] = await Promise.all([
    usage.today(now),
    safe(store.bankStats(), null),
    safe(gamesLast7Days(), []),
    safe(outcomesByDay(new Date(now)), []),
  ]);

  const services = chain.lanesHealth(now).map((lane) => {
    const s = shared.get(lane.id);
    return { ...lane, usedToday: Math.max(lane.usedToday, s?.requests || 0), okToday: s?.ok || 0, failedToday: (s?.failed || 0) + (s?.rateLimited || 0) };
  });

  return {
    enabled: settings.isEnabled(),
    realAi: llmEnabled(),
    services,
    servicesReady: services.filter((s) => s.state === 'ready').length,
    bank: bank && {
      activeQuestions: bank.active,
      prepared: bank.prepared,
      preparedPercent: bank.active ? Math.round((bank.prepared / bank.active) * 100) : 0,
      // How often the AI agreed with our answer key, among prepared questions.
      agreedPercent: bank.prepared ? Math.round((bank.agreed / bank.prepared) * 100) : null,
      toCheck: bank.to_check,
    },
    games: { playingNow: runner.stats().playing, last7Days: games },
    // Shown on the admin's Quiz > AI players tab.
    outcomes,
    answers: refusals.view(),
    background: warmer.status(),
  };
}

module.exports = { health, outcomesByDay, toCheck: (limit) => store.toCheck(limit) };
