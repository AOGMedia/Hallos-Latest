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

const safe = (promise, fallback) => promise.catch((error) => {
  console.warn('[QuizBots] Health view:', error.message);
  return fallback;
});

async function health() {
  const now = Date.now();
  await usage.refresh(now);
  const [shared, bank, games] = await Promise.all([
    usage.today(now),
    safe(store.bankStats(), null),
    safe(gamesLast7Days(), []),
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
    background: warmer.status(),
  };
}

module.exports = { health, toCheck: (limit) => store.toCheck(limit) };
