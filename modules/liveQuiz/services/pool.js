const { QueryTypes } = require('sequelize');
const sequelize = require('../../../config/db');
const { LiveQuizError, unavailable } = require('../errors');
const { isReady } = require('../storage/ensureTables');
const { validateQuestion, DIFFICULTIES } = require('../rules/question');
const { checkPath, isUuid } = require('./taxonomy');

/**
 * The admin-managed question pool hosts pick from. Separate from the 1v1 quiz
 * bank. Questions are never deleted, only switched off: quizzes copy the
 * questions they use, so a change here never alters an approved quiz.
 */
const select = (sql, replacements, transaction) =>
  sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

const assertReady = () => {
  if (!isReady()) throw unavailable();
};

const isUniqueViolation = (error) => error?.original?.code === '23505' || error?.parent?.code === '23505';
const duplicate = () => new LiveQuizError(409, 'This question is already in the pool.', { field: 'text' });

const SELECT_QUESTION = `
  SELECT q.*, c.name AS category_name, s.name AS subject_name, t.name AS topic_name
    FROM live_quiz_pool_questions q
    JOIN live_quiz_categories c ON c.id = q.category_id
    LEFT JOIN live_quiz_subjects s ON s.id = q.subject_id
    LEFT JOIN live_quiz_topics t ON t.id = q.topic_id`;

const toItem = (row) => ({
  id: row.id,
  text: row.text,
  options: row.options,
  correctIndex: row.correct_index,
  difficulty: row.difficulty,
  category: { id: row.category_id, name: row.category_name },
  subject: row.subject_id ? { id: row.subject_id, name: row.subject_name } : null,
  topic: row.topic_id ? { id: row.topic_id, name: row.topic_name } : null,
  active: row.active,
  usageCount: row.usage_count,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** Escapes % and _ so a search for "100%" finds that text, not everything. */
const likePattern = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const clampInt = (value, fallback, min, max) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

/**
 * One page of questions. Filters: categoryId, subjectId, topicId, difficulty,
 * q (text search), status (active | inactive | all; default active).
 */
async function list(filters = {}) {
  assertReady();
  const page = clampInt(filters.page, 1, 1, 100000);
  const limit = clampInt(filters.limit, 20, 1, 100);
  const where = [];
  const replacements = { limit, offset: (page - 1) * limit };

  for (const [param, column] of [['categoryId', 'category_id'], ['subjectId', 'subject_id'], ['topicId', 'topic_id']]) {
    const value = filters[param];
    if (!value) continue;
    // An id that can't exist matches nothing (rather than an error).
    if (!isUuid(value)) return { items: [], pagination: { page, limit, total: 0, totalPages: 0 } };
    where.push(`q.${column} = :${param}`);
    replacements[param] = value;
  }
  if (DIFFICULTIES.includes(filters.difficulty)) {
    where.push('q.difficulty = :difficulty');
    replacements.difficulty = filters.difficulty;
  }
  const status = ['active', 'inactive', 'all'].includes(filters.status) ? filters.status : 'active';
  if (status !== 'all') where.push(status === 'active' ? 'q.active' : 'NOT q.active');
  const q = typeof filters.q === 'string' ? filters.q.trim().slice(0, 100) : '';
  if (q) {
    // Backslash is PostgreSQL's default LIKE escape, which likePattern relies on.
    where.push('q.text ILIKE :q');
    replacements.q = likePattern(q);
  }

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, [{ total }]] = await Promise.all([
    select(`${SELECT_QUESTION} ${clause} ORDER BY q.created_at DESC, q.id LIMIT :limit OFFSET :offset`, replacements),
    select(`SELECT COUNT(*)::int AS total FROM live_quiz_pool_questions q ${clause}`, replacements),
  ]);
  return { items: rows.map(toItem), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

async function get(id, transaction) {
  assertReady();
  if (!isUuid(id)) throw notFound();
  const [row] = await select(`${SELECT_QUESTION} WHERE q.id = :id`, { id }, transaction);
  if (!row) throw notFound();
  return toItem(row);
}
const notFound = () => new LiveQuizError(404, 'That question no longer exists. Reload and try again.');

/** Adds a question: { text, options, correctIndex, difficulty, categoryId, subjectId?, topicId? }. */
async function create(input, actor) {
  assertReady();
  const question = validateQuestion(input);
  return sequelize.transaction(async (transaction) => {
    const path = await checkPath(input ?? {}, transaction);
    try {
      const [row] = await select(
        `INSERT INTO live_quiz_pool_questions
           (text, text_key, options, correct_index, difficulty, category_id, subject_id, topic_id, created_by, updated_by)
         VALUES (:text, :textKey, CAST(:options AS JSONB), :correctIndex, :difficulty, :categoryId, :subjectId, :topicId, :actor, :actor)
         RETURNING id`,
        { ...question, options: JSON.stringify(question.options), ...path, actor: actor.id },
        transaction
      );
      return get(row.id, transaction);
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate();
      throw error;
    }
  });
}

/** Replaces a question's text, options, answer, difficulty and place in the taxonomy. */
async function update(id, input, actor) {
  assertReady();
  if (!isUuid(id)) throw notFound();
  const question = validateQuestion(input);
  return sequelize.transaction(async (transaction) => {
    const path = await checkPath(input ?? {}, transaction);
    try {
      const [row] = await select(
        `UPDATE live_quiz_pool_questions
            SET text = :text, text_key = :textKey, options = CAST(:options AS JSONB), correct_index = :correctIndex,
                difficulty = :difficulty, category_id = :categoryId, subject_id = :subjectId, topic_id = :topicId,
                updated_by = :actor, updated_at = NOW()
          WHERE id = :id
          RETURNING id`,
        { id, ...question, options: JSON.stringify(question.options), ...path, actor: actor.id },
        transaction
      );
      if (!row) throw notFound();
      return get(row.id, transaction);
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate();
      throw error;
    }
  });
}

/** Switches a question on (hosts can pick it) or off (hidden from hosts, kept for history). */
async function setActive(id, active, actor) {
  assertReady();
  if (typeof active !== 'boolean') throw new LiveQuizError(400, 'Say whether the question is on or off.', { field: 'active' });
  if (!isUuid(id)) throw notFound();
  const [row] = await select(
    `UPDATE live_quiz_pool_questions SET active = :active, updated_by = :actor, updated_at = NOW() WHERE id = :id RETURNING id`,
    { id, active, actor: actor.id }
  );
  if (!row) throw notFound();
  return get(row.id);
}

module.exports = { list, get, create, update, setActive, toItem };
