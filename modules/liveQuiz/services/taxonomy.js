const { QueryTypes } = require('sequelize');
const sequelize = require('../../../config/db');
const { LiveQuizError, unavailable } = require('../errors');
const { isReady } = require('../storage/ensureTables');
const { validateName } = require('../rules/question');

/**
 * The question pool's three levels: category → subject → topic. Each level has
 * the same operations (create, rename, delete), so they share one
 * implementation driven by LEVELS below.
 *
 * Deleting is refused while any question uses that level (or anything under
 * it); an empty category takes its empty subjects and topics with it.
 */
const LEVELS = {
  category: { table: 'live_quiz_categories', parent: null, column: 'category_id', label: 'category' },
  subject: { table: 'live_quiz_subjects', parent: 'category', parentColumn: 'category_id', column: 'subject_id', label: 'subject' },
  topic: { table: 'live_quiz_topics', parent: 'subject', parentColumn: 'subject_id', column: 'topic_id', label: 'topic' },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID.test(value);

const select = (sql, replacements, transaction) =>
  sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

const assertReady = () => {
  if (!isReady()) throw unavailable();
};

const levelOf = (name) => {
  const level = LEVELS[name];
  if (!level) throw new LiveQuizError(404, 'Not found.');
  return level;
};

const isUniqueViolation = (error) => error?.original?.code === '23505' || error?.parent?.code === '23505';

async function findRow(level, id, transaction) {
  if (!isUuid(id)) return null;
  const [row] = await select(`SELECT * FROM ${level.table} WHERE id = :id`, { id }, transaction);
  return row ?? null;
}

// ---------- Reading ----------

/** The whole taxonomy as a tree, each node with how many pool questions use it. */
async function tree() {
  assertReady();
  const [categories, subjects, topics, counts] = await Promise.all([
    select('SELECT id, name FROM live_quiz_categories ORDER BY lower(name)'),
    select('SELECT id, category_id, name FROM live_quiz_subjects ORDER BY lower(name)'),
    select('SELECT id, subject_id, name FROM live_quiz_topics ORDER BY lower(name)'),
    select(
      `SELECT category_id, subject_id, topic_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE active)::int AS active
         FROM live_quiz_pool_questions GROUP BY category_id, subject_id, topic_id`
    ),
  ]);
  const tally = (match) =>
    counts.filter(match).reduce((sum, c) => ({ total: sum.total + c.total, active: sum.active + c.active }), { total: 0, active: 0 });

  return categories.map((c) => ({
    id: c.id,
    name: c.name,
    ...countsOf(tally((x) => x.category_id === c.id)),
    subjects: subjects
      .filter((s) => s.category_id === c.id)
      .map((s) => ({
        id: s.id,
        name: s.name,
        ...countsOf(tally((x) => x.subject_id === s.id)),
        topics: topics
          .filter((t) => t.subject_id === s.id)
          .map((t) => ({ id: t.id, name: t.name, ...countsOf(tally((x) => x.topic_id === t.id)) })),
      })),
  }));
}
const countsOf = ({ total, active }) => ({ questionCount: total, activeCount: active });

// ---------- Changing ----------

async function create(levelName, { parentId, name }) {
  assertReady();
  const level = levelOf(levelName);
  const clean = validateName(name, level.label);
  if (level.parent && !(await findRow(LEVELS[level.parent], parentId))) {
    throw new LiveQuizError(404, `That ${LEVELS[level.parent].label} no longer exists. Reload and try again.`);
  }
  try {
    const [row] = await select(
      level.parent
        ? `INSERT INTO ${level.table} (${level.parentColumn}, name) VALUES (:parentId, :name) RETURNING id, name`
        : `INSERT INTO ${level.table} (name) VALUES (:name) RETURNING id, name`,
      { parentId, name: clean }
    );
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicateName(level, clean);
    throw error;
  }
}

async function rename(levelName, id, { name }) {
  assertReady();
  const level = levelOf(levelName);
  const clean = validateName(name, level.label);
  if (!(await findRow(level, id))) throw notFound(level);
  try {
    const [row] = await select(`UPDATE ${level.table} SET name = :name, updated_at = NOW() WHERE id = :id RETURNING id, name`, { id, name: clean });
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicateName(level, clean);
    throw error;
  }
}

async function remove(levelName, id) {
  assertReady();
  const level = levelOf(levelName);
  return sequelize.transaction(async (transaction) => {
    const row = await findRow(level, id, transaction);
    if (!row) throw notFound(level);
    // Lock it so a question can't be filed under it while it is being deleted.
    await select(`SELECT id FROM ${level.table} WHERE id = :id FOR UPDATE`, { id }, transaction);
    const [{ count }] = await select(
      `SELECT COUNT(*)::int AS count FROM live_quiz_pool_questions WHERE ${level.column} = :id`,
      { id },
      transaction
    );
    if (count > 0) {
      throw new LiveQuizError(
        409,
        `${row.name} has ${count} question${count === 1 ? '' : 's'}. Move or file ${count === 1 ? 'it' : 'them'} elsewhere first.`
      );
    }
    await sequelize.query(`DELETE FROM ${level.table} WHERE id = :id`, { replacements: { id }, transaction });
    return { id };
  });
}

const notFound = (level) => new LiveQuizError(404, `That ${level.label} no longer exists. Reload and try again.`);
const duplicateName = (level, name) =>
  new LiveQuizError(409, `There is already a ${level.label} called ${name}${level.parent ? ` in this ${LEVELS[level.parent].label}` : ''}.`, { field: 'name' });

// ---------- Used by the question pool ----------

/**
 * Checks a question's place in the taxonomy: the category exists, the subject
 * (if any) is in that category, the topic (if any) is in that subject.
 * Returns { categoryId, subjectId, topicId } with nulls for the levels not set.
 */
async function checkPath({ categoryId, subjectId, topicId }, transaction) {
  const subject = subjectId || null;
  const topic = topicId || null;
  if (!(await findRow(LEVELS.category, categoryId, transaction))) {
    throw new LiveQuizError(400, 'Choose a category.', { field: 'categoryId' });
  }
  if (topic && !subject) throw new LiveQuizError(400, 'Choose the subject for this topic.', { field: 'subjectId' });
  if (subject) {
    const row = await findRow(LEVELS.subject, subject, transaction);
    if (!row || row.category_id !== categoryId) throw new LiveQuizError(400, 'That subject isn’t in this category.', { field: 'subjectId' });
  }
  if (topic) {
    const row = await findRow(LEVELS.topic, topic, transaction);
    if (!row || row.subject_id !== subject) throw new LiveQuizError(400, 'That topic isn’t in this subject.', { field: 'topicId' });
  }
  return { categoryId, subjectId: subject, topicId: topic };
}

/**
 * For imports: finds each named level (ignoring case), or plans to create it.
 * `create: false` only looks (for a preview); `create: true` inserts what's
 * missing inside the caller's transaction. Results are cached in `cache`
 * (a Map the caller keeps for one import) so each name is looked up once.
 * Returns { categoryId, subjectId, topicId, created: ['category: Science', ...] }.
 */
async function resolvePathByNames({ category, subject, topic }, { create, transaction, cache }) {
  const created = [];
  const step = async (level, parentId, name) => {
    if (!name) return null;
    const cacheKey = `${level.label}|${parentId ?? ''}|${name.toLowerCase()}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const find = async () => {
      // A parent that is only planned (not created yet, during a preview) has no children in the database.
      if (level.parent && String(parentId).startsWith('new:')) return null;
      const [row] = await select(
        level.parent
          ? `SELECT id FROM ${level.table} WHERE ${level.parentColumn} = :parentId AND lower(name) = lower(:name)`
          : `SELECT id FROM ${level.table} WHERE lower(name) = lower(:name)`,
        { parentId, name },
        transaction
      );
      return row?.id ?? null;
    };
    let id = await find();
    if (!id) {
      created.push(`${level.label}: ${name}`);
      if (create) {
        // ON CONFLICT: someone else created the same name a moment ago; use theirs.
        const [row] = await select(
          level.parent
            ? `INSERT INTO ${level.table} (${level.parentColumn}, name) VALUES (:parentId, :name) ON CONFLICT DO NOTHING RETURNING id`
            : `INSERT INTO ${level.table} (name) VALUES (:name) ON CONFLICT DO NOTHING RETURNING id`,
          { parentId, name },
          transaction
        );
        id = row?.id ?? (await find());
      } else {
        id = `new:${cacheKey}`;
      }
    }
    cache.set(cacheKey, id);
    return id;
  };
  const categoryId = await step(LEVELS.category, null, category);
  const subjectId = await step(LEVELS.subject, categoryId, subject);
  const topicId = await step(LEVELS.topic, subjectId, topic);
  return { categoryId, subjectId, topicId, created };
}

module.exports = { LEVELS, isUuid, tree, create, rename, remove, checkPath, resolvePathByNames };
