const sequelize = require('../../../config/db');

/**
 * Creates the quiz module's own tables on boot, like the other ensure* steps:
 * only CREATE ... IF NOT EXISTS, safe to run again, never throws. Nothing
 * outside the module is touched. If it can't run, quiz classes report
 * themselves unavailable and the rest of Hallos carries on as normal.
 *
 * The question pool is separate from the 1v1 quiz bank (quiz_questions) on
 * purpose: hosts see these answers when they pick questions, and the 1v1 bank
 * must stay secret because people stake points on it.
 */
const STATEMENTS = [
  // Taxonomy: category → subject → topic. Names are unique (ignoring case) within their parent.
  `CREATE TABLE IF NOT EXISTS live_quiz_categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(80) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_categories_name ON live_quiz_categories (lower(name))',
  `CREATE TABLE IF NOT EXISTS live_quiz_subjects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    category_id UUID NOT NULL REFERENCES live_quiz_categories(id) ON DELETE CASCADE,
    name VARCHAR(80) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_subjects_name ON live_quiz_subjects (category_id, lower(name))',
  `CREATE TABLE IF NOT EXISTS live_quiz_topics (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subject_id UUID NOT NULL REFERENCES live_quiz_subjects(id) ON DELETE CASCADE,
    name VARCHAR(80) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_topics_name ON live_quiz_topics (subject_id, lower(name))',

  // The pool. Questions are never deleted (quizzes copy them), only switched off.
  // A question's taxonomy can't be deleted while it is in use (no cascade here).
  `CREATE TABLE IF NOT EXISTS live_quiz_pool_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    text TEXT NOT NULL,
    text_key TEXT NOT NULL,
    options JSONB NOT NULL,
    correct_index SMALLINT NOT NULL CHECK (correct_index BETWEEN 0 AND 4),
    difficulty VARCHAR(10) NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
    category_id UUID NOT NULL REFERENCES live_quiz_categories(id),
    subject_id UUID REFERENCES live_quiz_subjects(id),
    topic_id UUID REFERENCES live_quiz_topics(id),
    active BOOLEAN NOT NULL DEFAULT true,
    usage_count INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER,
    updated_by INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  // The same question can't be added twice (text compared ignoring case and spacing).
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_pool_questions_text ON live_quiz_pool_questions (md5(text_key))',
  'CREATE INDEX IF NOT EXISTS live_quiz_pool_questions_filter ON live_quiz_pool_questions (category_id, subject_id, topic_id, difficulty)',
  'CREATE INDEX IF NOT EXISTS live_quiz_pool_questions_recent ON live_quiz_pool_questions (active, created_at DESC)',

  // ---------- Quiz classes (step 2: building, review, reward holds) ----------
  // A show is what the host builds (title, look, teams, currency). Each run of
  // it is an episode (date, questions, rewards, status). A one-off quiz is a
  // show with one episode; repeating shows add more later.
  `CREATE TABLE IF NOT EXISTS live_quiz_shows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    host_id INTEGER NOT NULL,
    title VARCHAR(120) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    cover_url TEXT,
    kind VARCHAR(12) NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard', 'competition')),
    schedule VARCHAR(8) NOT NULL DEFAULT 'one_off' CHECK (schedule IN ('one_off', 'series')),
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN' CHECK (currency IN ('NGN', 'USD')),
    sponsor_name VARCHAR(80),
    sponsor_logo_url TEXT,
    sponsor_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_shows_host ON live_quiz_shows (host_id)',
  `CREATE TABLE IF NOT EXISTS live_quiz_teams (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    show_id UUID NOT NULL REFERENCES live_quiz_shows(id) ON DELETE CASCADE,
    position SMALLINT NOT NULL,
    name VARCHAR(60) NOT NULL,
    badge VARCHAR(8) NOT NULL,
    colour VARCHAR(16) NOT NULL,
    join_token VARCHAR(32) NOT NULL,
    cap INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_teams_name ON live_quiz_teams (show_id, lower(name))',
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_teams_token ON live_quiz_teams (join_token)',
  `CREATE TABLE IF NOT EXISTS live_quiz_episodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    show_id UUID NOT NULL REFERENCES live_quiz_shows(id) ON DELETE CASCADE,
    number INTEGER NOT NULL DEFAULT 1,
    status VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN
      ('draft', 'in_review', 'changes_requested', 'rejected', 'awaiting_funds', 'open', 'live', 'ended', 'cancelled')),
    starts_at TIMESTAMPTZ,
    duration_minutes INTEGER NOT NULL DEFAULT 60,
    max_contestants INTEGER NOT NULL DEFAULT 100,
    price_points NUMERIC(12, 2) NOT NULL DEFAULT 0,
    points_easy INTEGER NOT NULL DEFAULT 10,
    points_medium INTEGER NOT NULL DEFAULT 20,
    points_hard INTEGER NOT NULL DEFAULT 30,
    answer_seconds INTEGER NOT NULL DEFAULT 10,
    turn_mode BOOLEAN NOT NULL DEFAULT false,
    version INTEGER NOT NULL DEFAULT 1,
    review_reason TEXT,
    review_notes JSONB NOT NULL DEFAULT '[]',
    submitted_at TIMESTAMPTZ,
    reviewed_at TIMESTAMPTZ,
    reviewed_by INTEGER,
    cancelled_at TIMESTAMPTZ,
    cancel_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_episodes_show ON live_quiz_episodes (show_id, number)',
  'CREATE INDEX IF NOT EXISTS live_quiz_episodes_status ON live_quiz_episodes (status, starts_at)',
  // The quiz's own copy of each question: editing the pool never changes a quiz.
  `CREATE TABLE IF NOT EXISTS live_quiz_episode_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    source VARCHAR(4) NOT NULL CHECK (source IN ('host', 'pool')),
    pool_question_id UUID,
    text TEXT NOT NULL,
    options JSONB NOT NULL,
    correct_index SMALLINT NOT NULL CHECK (correct_index BETWEEN 0 AND 4),
    difficulty VARCHAR(10) NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
    category_id UUID,
    subject_id UUID,
    topic_id UUID,
    seconds INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_episode_questions_order ON live_quiz_episode_questions (episode_id, position)',
  // Prizes in points: one row per position (1st, 2nd…), plus optional per-correct bonus and team pool.
  `CREATE TABLE IF NOT EXISTS live_quiz_rewards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    kind VARCHAR(12) NOT NULL CHECK (kind IN ('position', 'per_correct', 'team_pool')),
    position INTEGER NOT NULL DEFAULT 0,
    points NUMERIC(12, 2) NOT NULL CHECK (points > 0)
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_rewards_unique ON live_quiz_rewards (episode_id, kind, position)',
  // Money held for an episode, in the show's currency (minor units). Each
  // movement also has its own row in the wallet ledger (financial_transactions).
  `CREATE TABLE IF NOT EXISTS live_quiz_escrow (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id),
    user_id INTEGER NOT NULL,
    kind VARCHAR(16) NOT NULL CHECK (kind IN ('reward_hold')),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency VARCHAR(3) NOT NULL,
    points NUMERIC(12, 2) NOT NULL,
    minor_per_point BIGINT NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'paid')),
    hold_reference VARCHAR(80) NOT NULL,
    release_reference VARCHAR(80),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    settled_at TIMESTAMPTZ
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_escrow_episode ON live_quiz_escrow (episode_id, status)',
  // At most one live hold per episode, so a retried approval can never hold twice.
  "CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_escrow_one_hold ON live_quiz_escrow (episode_id) WHERE kind = 'reward_hold' AND status = 'held'",
  // What happened to an episode and who did it, for the host and staff.
  `CREATE TABLE IF NOT EXISTS live_quiz_activity (
    id BIGSERIAL PRIMARY KEY,
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    actor_id INTEGER,
    action VARCHAR(40) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_activity_episode ON live_quiz_activity (episode_id, created_at)',

  // ---- Step 3: registration ----
  // One row per person per episode. 'pending' while a card checkout is open;
  // 'confirmed' once free, paid from the wallet, or the card payment arrived.
  `CREATE TABLE IF NOT EXISTS live_quiz_registrations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    team_id UUID REFERENCES live_quiz_teams(id) ON DELETE SET NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
    method VARCHAR(6) NOT NULL CHECK (method IN ('free', 'wallet', 'card')),
    is_test BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    confirmed_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    reminded_day_at TIMESTAMPTZ,
    reminded_soon_at TIMESTAMPTZ
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_registrations_one ON live_quiz_registrations (episode_id, user_id)',
  'CREATE INDEX IF NOT EXISTS live_quiz_registrations_user ON live_quiz_registrations (user_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS live_quiz_registrations_team ON live_quiz_registrations (team_id) WHERE status = \'confirmed\'',
  // Each payment attempt for a registration (wallet or card), and its refund.
  // Registration fees are held here until the quiz ends (paid out in step 5).
  `CREATE TABLE IF NOT EXISTS live_quiz_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    registration_id UUID NOT NULL REFERENCES live_quiz_registrations(id) ON DELETE CASCADE,
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id),
    user_id INTEGER NOT NULL,
    method VARCHAR(6) NOT NULL CHECK (method IN ('wallet', 'card')),
    gateway VARCHAR(10) CHECK (gateway IN ('paystack', 'stripe', 'whop')),
    reference VARCHAR(120) NOT NULL,
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('NGN', 'USD')),
    price_points NUMERIC(12, 2) NOT NULL,
    minor_per_point BIGINT NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'initiated' CHECK (status IN
      ('initiated', 'paid', 'abandoned', 'refund_pending', 'refund_sent', 'refunded', 'refund_failed', 'settled')),
    is_test BOOLEAN NOT NULL DEFAULT false,
    refund_reason VARCHAR(40),
    refund_id VARCHAR(120),
    refund_reference VARCHAR(120),
    refund_attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    paid_at TIMESTAMPTZ,
    refunded_at TIMESTAMPTZ
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_payments_reference ON live_quiz_payments (reference)',
  // Tables made before Whop: widen the gateway check once (a no-op when it already allows whop).
  `DO $whop$
   BEGIN
     IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'live_quiz_payments_gateway_check'
                 AND pg_get_constraintdef(oid) NOT LIKE '%whop%') THEN
       ALTER TABLE live_quiz_payments DROP CONSTRAINT live_quiz_payments_gateway_check;
       ALTER TABLE live_quiz_payments ADD CONSTRAINT live_quiz_payments_gateway_check CHECK (gateway IN ('paystack', 'stripe', 'whop'));
     END IF;
   END $whop$`,
  'CREATE INDEX IF NOT EXISTS live_quiz_payments_registration ON live_quiz_payments (registration_id)',
  'CREATE INDEX IF NOT EXISTS live_quiz_payments_episode ON live_quiz_payments (episode_id, status)',
  "CREATE INDEX IF NOT EXISTS live_quiz_payments_refunds ON live_quiz_payments (next_attempt_at) WHERE status IN ('refund_pending', 'refund_sent')",
  // At most one paid (held) payment per registration: a second one is refunded.
  "CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_payments_one_paid ON live_quiz_payments (registration_id) WHERE status = 'paid'",

  // ---- Poster cards ----
  // How the show's card looks on the quiz classes page: one of the title
  // styles (NULL = we pick one from the id), and whether the cover picture
  // already shows the title (so the card doesn't print it again).
  'ALTER TABLE live_quiz_shows ADD COLUMN IF NOT EXISTS poster_style VARCHAR(12)',
  'ALTER TABLE live_quiz_shows ADD COLUMN IF NOT EXISTS poster_hide_title BOOLEAN NOT NULL DEFAULT FALSE',

  // ---- Step 4: the quiz room ----
  // Live state on the episode: its video call, when it went live and ended,
  // pauses, the host's last ping, the room's chat settings, and the event counter
  // (every room event carries the next number, so clients can spot a gap).
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS call_id VARCHAR(64)',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS live_at TIMESTAMPTZ',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ',
  // The host tidied it away (finished quizzes only); and when the play-by-play was cleared.
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS pruned_at TIMESTAMPTZ',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS end_reason VARCHAR(20)',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS pause_reason VARCHAR(12)',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS host_seen_at TIMESTAMPTZ',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS slow_mode_seconds INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS event_seq BIGINT NOT NULL DEFAULT 0',
  "CREATE INDEX IF NOT EXISTS live_quiz_episodes_live ON live_quiz_episodes (status) WHERE status = 'live'",
  // Everyone who joined the room: co-hosts, chat mutes, removals, and the
  // contestant's current device ("seat": the newest device plays).
  `CREATE TABLE IF NOT EXISTS live_quiz_room_members (
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    cohost BOOLEAN NOT NULL DEFAULT false,
    chat_muted BOOLEAN NOT NULL DEFAULT false,
    removed BOOLEAN NOT NULL DEFAULT false,
    seat VARCHAR(40),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (episode_id, user_id)
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_room_members_cohosts ON live_quiz_room_members (episode_id) WHERE cohost',
  // One row per pushed question. Deadlines live here, so a restart resumes them.
  `CREATE TABLE IF NOT EXISTS live_quiz_rounds (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    question_id UUID NOT NULL REFERENCES live_quiz_episode_questions(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answering', 'won', 'timed_out', 'skipped')),
    points INTEGER NOT NULL DEFAULT 0,
    seconds INTEGER NOT NULL,
    turn_team_id UUID,
    open_to_all BOOLEAN NOT NULL DEFAULT false,
    opened_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deadline_at TIMESTAMPTZ,
    remaining_ms INTEGER,
    answerer_id INTEGER,
    picked_at TIMESTAMPTZ,
    answer_deadline_at TIMESTAMPTZ,
    winner_id INTEGER,
    closed_at TIMESTAMPTZ
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_rounds_one_open ON live_quiz_rounds (episode_id) WHERE status IN ('open', 'answering')",
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_rounds_question ON live_quiz_rounds (episode_id, question_id)',
  "CREATE INDEX IF NOT EXISTS live_quiz_rounds_due ON live_quiz_rounds (deadline_at, answer_deadline_at) WHERE status IN ('open', 'answering')",
  // Raised hands, in arrival order. up -> picked -> done, or up -> down (lowered).
  `CREATE TABLE IF NOT EXISTS live_quiz_hands (
    round_id UUID NOT NULL REFERENCES live_quiz_rounds(id) ON DELETE CASCADE,
    episode_id UUID NOT NULL,
    user_id INTEGER NOT NULL,
    team_id UUID,
    state VARCHAR(8) NOT NULL DEFAULT 'up' CHECK (state IN ('up', 'down', 'picked', 'done')),
    raised_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (round_id, user_id)
  )`,
  "CREATE INDEX IF NOT EXISTS live_quiz_hands_queue ON live_quiz_hands (round_id, raised_at) WHERE state = 'up'",
  // One answer per person per round (a timeout counts as an answer with no option).
  `CREATE TABLE IF NOT EXISTS live_quiz_attempts (
    round_id UUID NOT NULL REFERENCES live_quiz_rounds(id) ON DELETE CASCADE,
    episode_id UUID NOT NULL,
    user_id INTEGER NOT NULL,
    option_index SMALLINT,
    correct BOOLEAN NOT NULL,
    points INTEGER NOT NULL DEFAULT 0,
    answer_ms INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (round_id, user_id)
  )`,
  // Running totals, changed in the same transaction as each answer.
  `CREATE TABLE IF NOT EXISTS live_quiz_scores (
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    team_id UUID,
    answered INTEGER NOT NULL DEFAULT 0,
    correct INTEGER NOT NULL DEFAULT 0,
    points INTEGER NOT NULL DEFAULT 0,
    answer_ms BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (episode_id, user_id)
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_scores_board ON live_quiz_scores (episode_id, points DESC, correct DESC, answer_ms)',
  // Gifts sent in the room. The host's share is credited at once.
  `CREATE TABLE IF NOT EXISTS live_quiz_gifts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id),
    sender_id INTEGER NOT NULL,
    host_id INTEGER NOT NULL,
    gift_code VARCHAR(20) NOT NULL,
    points NUMERIC(12, 2) NOT NULL,
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('NGN', 'USD')),
    minor_per_point BIGINT NOT NULL,
    host_share_minor BIGINT NOT NULL,
    idempotency_key VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_gifts_episode ON live_quiz_gifts (episode_id, created_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_gifts_once ON live_quiz_gifts (sender_id, idempotency_key)',

  // ---- Step 5: paying out ----
  // One row per ended episode once its money has been settled (or tried and
  // failed). 'paid' is final: the payout job never runs twice for an episode.
  `CREATE TABLE IF NOT EXISTS live_quiz_settlements (
    episode_id UUID PRIMARY KEY REFERENCES live_quiz_episodes(id),
    status VARCHAR(8) NOT NULL CHECK (status IN ('paid', 'failed')),
    summary JSONB NOT NULL DEFAULT '{}',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    settled_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  "CREATE INDEX IF NOT EXISTS live_quiz_settlements_failed ON live_quiz_settlements (updated_at) WHERE status = 'failed'",
  // Every wallet credit the payout made: prizes to winners, unused rewards and
  // the registration fees to the host. The idempotency key is unique, so the
  // same prize can never be credited twice.
  `CREATE TABLE IF NOT EXISTS live_quiz_payouts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id),
    user_id INTEGER NOT NULL,
    kind VARCHAR(12) NOT NULL CHECK (kind IN ('position', 'per_correct', 'team_pool', 'leftover', 'fees')),
    position INTEGER NOT NULL DEFAULT 0,
    team_id UUID,
    points NUMERIC(12, 2) NOT NULL DEFAULT 0,
    gross_minor BIGINT NOT NULL,
    fee_minor BIGINT NOT NULL DEFAULT 0,
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency VARCHAR(3) NOT NULL CHECK (currency IN ('NGN', 'USD')),
    ledger_reference VARCHAR(80) NOT NULL,
    idempotency_key VARCHAR(160) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS live_quiz_payouts_once ON live_quiz_payouts (idempotency_key)',
  'CREATE INDEX IF NOT EXISTS live_quiz_payouts_episode ON live_quiz_payouts (episode_id, user_id)',
  'CREATE INDEX IF NOT EXISTS live_quiz_payouts_user ON live_quiz_payouts (user_id, created_at DESC)',
  // The quiz classes page's "Last week's winners" reads recent payouts.
  'CREATE INDEX IF NOT EXISTS live_quiz_payouts_recent ON live_quiz_payouts (created_at DESC)',
  // The daily money check: one row per run, with whatever didn't add up.
  // Read-only over the money tables; staff see the latest run.
  `CREATE TABLE IF NOT EXISTS live_quiz_money_checks (
    id BIGSERIAL PRIMARY KEY,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    checked INTEGER NOT NULL DEFAULT 0,
    problems JSONB NOT NULL DEFAULT '[]'
  )`,
  'CREATE INDEX IF NOT EXISTS live_quiz_money_checks_latest ON live_quiz_money_checks (checked_at DESC)',
  // The nightly clean-up clears these by quiz (services/prune.js).
  'CREATE INDEX IF NOT EXISTS live_quiz_hands_episode ON live_quiz_hands (episode_id)',
  'CREATE INDEX IF NOT EXISTS live_quiz_attempts_episode ON live_quiz_attempts (episode_id)',
  // Recording: what the host chose ('off', 'full' = the whole quiz, 'manual' =
  // only the parts they start), and whether it's recording right now.
  "ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS record_mode VARCHAR(10) NOT NULL DEFAULT 'off'",
  'ALTER TABLE live_quiz_episodes ADD COLUMN IF NOT EXISTS recording_since TIMESTAMPTZ',
  // One row per recording file the host saved or threw away. Files the host
  // hasn't decided on yet aren't here: they're read from GetStream. 'saving'
  // copies the file to our storage (retried by the sweeper), then 'saved'.
  `CREATE TABLE IF NOT EXISTS live_quiz_recordings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id UUID NOT NULL REFERENCES live_quiz_episodes(id) ON DELETE CASCADE,
    filename VARCHAR(255) NOT NULL,
    status VARCHAR(10) NOT NULL CHECK (status IN ('saving', 'saved', 'failed', 'discarded')),
    is_public BOOLEAN NOT NULL DEFAULT false,
    storage_key VARCHAR(500),
    url VARCHAR(1000),
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error VARCHAR(500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    saved_at TIMESTAMPTZ,
    UNIQUE (episode_id, filename)
  )`,
  "CREATE INDEX IF NOT EXISTS live_quiz_recordings_saving ON live_quiz_recordings (created_at) WHERE status = 'saving'",

  // ---- The host's gifts to players ----
  // Who a gift went to: null is the host (every gift before this), otherwise the player the host gifted.
  // host_share_minor then holds what that player received.
  'ALTER TABLE live_quiz_gifts ADD COLUMN IF NOT EXISTS recipient_id INTEGER',
  'CREATE INDEX IF NOT EXISTS live_quiz_gifts_recipient ON live_quiz_gifts (episode_id, recipient_id) WHERE recipient_id IS NOT NULL',
];

let ready = false;

async function ensureTables() {
  try {
    for (const statement of STATEMENTS) await sequelize.query(statement);
    ready = true;
    console.log('✅ Quiz classes ready');
  } catch (error) {
    console.error('⚠️ Quiz classes setup failed; they stay unavailable, everything else is unaffected:', error.message);
  }
}

module.exports = { ensureTables, isReady: () => ready };
