const sequelize = require('../../../config/db');

/**
 * Creates this module's own tables on boot, like the other ensure* steps: only
 * CREATE ... IF NOT EXISTS, safe to run again, never throws. Nothing outside
 * the module is changed. If it can't run, AI players report themselves
 * unavailable and the rest of Hallos carries on as normal.
 *
 * Runs after sequelize.sync(), so quiz_matches and "Users" already exist.
 */
const STATEMENTS = [
  // Which platform account plays as each AI player. A match must name real
  // users (quiz_matches and quiz_match_answers reference "Users"), so every AI
  // player has one. These accounts can never sign in (random password, an
  // email address that can't receive mail) and never get a quiz profile, so
  // they can't appear on any leaderboard.
  `CREATE TABLE IF NOT EXISTS quiz_bot_accounts (
    persona_key VARCHAR(32) PRIMARY KEY,
    user_id INTEGER NOT NULL UNIQUE REFERENCES "Users"(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,

  // One row per AI game. The match itself is an ordinary quiz_matches row; this
  // holds what only the AI side needs: its plan (decided at the start, so a
  // restart replays the same game) and which server is running it (a lease, so
  // two servers can never play the same AI twice).
  `CREATE TABLE IF NOT EXISTS quiz_bot_matches (
    match_id UUID PRIMARY KEY REFERENCES quiz_matches(id) ON DELETE CASCADE,
    persona_key VARCHAR(32) NOT NULL,
    bot_user_id INTEGER NOT NULL,
    human_user_id INTEGER NOT NULL,
    category_id UUID,
    plan JSONB,
    status VARCHAR(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
    end_reason VARCHAR(20),
    runner_id VARCHAR(80),
    lease_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended_at TIMESTAMPTZ
  )`,
  // The hourly limit per player, and the count of games running now.
  'CREATE INDEX IF NOT EXISTS quiz_bot_matches_human_recent ON quiz_bot_matches (human_user_id, created_at DESC)',
  "CREATE INDEX IF NOT EXISTS quiz_bot_matches_active ON quiz_bot_matches (lease_until) WHERE status = 'active'",

  // What a real AI answered for each question, asked once and kept. content_hash
  // is md5 of the question text and options when it was asked: an edited
  // question no longer matches, so it is asked again. answer is NULL when the
  // AI couldn't answer it; next_try_at spaces out the retries.
  `CREATE TABLE IF NOT EXISTS quiz_bot_knowledge (
    question_id UUID PRIMARY KEY REFERENCES quiz_questions(id) ON DELETE CASCADE,
    content_hash CHAR(32) NOT NULL,
    answer VARCHAR(1),
    confidence REAL,
    lane VARCHAR(120),
    attempts SMALLINT NOT NULL DEFAULT 0,
    next_try_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,

  // Requests sent to each AI provider and model per day (UTC), shared by every
  // server, so the free daily allowances are never overrun.
  `CREATE TABLE IF NOT EXISTS quiz_bot_provider_usage (
    day DATE NOT NULL,
    lane VARCHAR(120) NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    ok INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    rate_limited INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, lane)
  )`,

  // Background jobs that only one server should run at a time.
  `CREATE TABLE IF NOT EXISTS quiz_bot_leases (
    name VARCHAR(40) PRIMARY KEY,
    runner_id VARCHAR(80) NOT NULL,
    lease_until TIMESTAMPTZ NOT NULL
  )`,
];

let ready = false;

async function ensureTables() {
  try {
    for (const statement of STATEMENTS) await sequelize.query(statement);
    ready = true;
    return true;
  } catch (error) {
    console.error('⚠️ AI player tables could not be created; AI players stay unavailable, everything else is unaffected:', error.message);
    return false;
  }
}

module.exports = { ensureTables, isReady: () => ready };
