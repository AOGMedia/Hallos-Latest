const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const sequelize = require('../../../config/db');
const { LiveQuizError, unavailable } = require('../errors');
const { isReady } = require('../storage/ensureTables');
const { checkImportRow } = require('../rules/importRow');
const { resolvePathByNames } = require('./taxonomy');

/**
 * Bulk import of pool questions from a spreadsheet the admin app has read.
 *
 * Two steps, same checks:
 *   preview(rows)        changes nothing; says what would be added, skipped and created
 *   commit(rows, actor)  adds them all in one transaction, or nothing if any row is wrong
 *
 * Questions already in the pool, or repeated in the file, are skipped (not errors).
 * Missing categories, subjects and topics are created, and listed in the preview first.
 */
const MAX_ROWS = 1000;

const md5 = (text) => crypto.createHash('md5').update(text).digest('hex');

function readRows(rows) {
  if (!isReady()) throw unavailable();
  if (!Array.isArray(rows) || rows.length === 0) throw new LiveQuizError(400, 'The file has no questions.', { field: 'rows' });
  if (rows.length > MAX_ROWS) throw new LiveQuizError(400, `Import at most ${MAX_ROWS} questions at a time. Split the file.`, { field: 'rows' });
  // `line` is the row's line in the file, so errors point at what people see in their spreadsheet.
  return rows.map((row, i) => ({ ...checkImportRow(row), line: Number.isInteger(row?.line) && row.line > 0 ? row.line : i + 2 }));
}

/** Looks at every row; with `create`, also files missing taxonomy (inside `transaction`). */
async function analyse(checked, { create, transaction }) {
  const errors = [];
  for (const row of checked) {
    for (const p of row.problems) errors.push({ line: row.line, field: p.field, message: p.message });
  }
  const valid = checked.filter((row) => row.problems.length === 0);

  // Duplicates: already in the pool, or earlier in this file.
  const keys = [...new Set(valid.map((row) => row.question.textKey))];
  const existing = keys.length
    ? new Set(
        (
          await sequelize.query('SELECT text_key FROM live_quiz_pool_questions WHERE md5(text_key) IN (:hashes)', {
            replacements: { hashes: keys.map(md5) },
            type: QueryTypes.SELECT,
            transaction,
          })
        ).map((r) => r.text_key)
      )
    : new Set();
  const seen = new Set();
  const duplicates = [];
  const toAdd = [];
  for (const row of valid) {
    const key = row.question.textKey;
    if (existing.has(key) || seen.has(key)) {
      duplicates.push({ line: row.line, text: row.question.text, reason: existing.has(key) ? 'Already in the pool' : 'Repeated in this file' });
    } else {
      seen.add(key);
      toAdd.push(row);
    }
  }

  // Taxonomy is only resolved when the file is otherwise fine (it may create things).
  const cache = new Map();
  const creates = new Set();
  if (!errors.length) {
    for (const row of toAdd) {
      const resolved = await resolvePathByNames(row.path, { create, transaction, cache });
      resolved.created.forEach((c) => creates.add(c));
      row.ids = resolved;
    }
  }
  return { errors, duplicates, toAdd, creates: [...creates] };
}

const summary = (checked, { errors, duplicates, toAdd, creates }) => ({
  rows: checked.length,
  toAdd: errors.length ? 0 : toAdd.length,
  duplicates,
  errors,
  creates,
});

async function preview(rows) {
  const checked = readRows(rows);
  return summary(checked, await analyse(checked, { create: false }));
}

async function commit(rows, actor) {
  const checked = readRows(rows);
  return sequelize.transaction(async (transaction) => {
    const result = await analyse(checked, { create: true, transaction });
    if (result.errors.length) {
      throw new LiveQuizError(400, `${result.errors.length} problem${result.errors.length === 1 ? '' : 's'} in the file. Nothing was imported.`, {
        details: summary(checked, result),
      });
    }
    let added = 0;
    for (const row of result.toAdd) {
      const { question, ids } = row;
      // ON CONFLICT: a question someone added since the preview is skipped, not an error.
      const inserted = await sequelize.query(
        `INSERT INTO live_quiz_pool_questions
           (text, text_key, options, correct_index, difficulty, category_id, subject_id, topic_id, created_by, updated_by)
         VALUES (:text, :textKey, CAST(:options AS JSONB), :correctIndex, :difficulty, :categoryId, :subjectId, :topicId, :actor, :actor)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        {
          replacements: {
            ...question,
            options: JSON.stringify(question.options),
            categoryId: ids.categoryId,
            subjectId: ids.subjectId,
            topicId: ids.topicId,
            actor: actor.id,
          },
          type: QueryTypes.SELECT,
          transaction,
        }
      );
      added += inserted.length;
    }
    console.log(`[LiveQuiz] Pool import by staff ${actor.id}: ${added} added, ${result.duplicates.length} skipped`);
    return { added, skipped: result.duplicates.length + (result.toAdd.length - added), created: result.creates };
  });
}

module.exports = { preview, commit, MAX_ROWS };
