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
