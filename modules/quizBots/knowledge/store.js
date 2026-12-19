const sequelize = require('../../../config/db');

/**
 * quiz_bot_knowledge: what a real AI answered for each question, kept so every
 * question is asked once, not once per game.
 *
 * The fingerprint (md5 of the question text and options) is worked out by
 * Postgres from the row itself, both when reading and when choosing what to
 * ask, so an edited question stops matching its old answer and is asked again.
 */
const HASH = `md5(COALESCE(q.question_text, '') || '|' || COALESCE(q.options::text, ''))`;
// Whether a saved answer is still for the question as it reads now. The cheap
// date check comes first, so the fingerprint is only worked out for the few
// questions touched since they were asked, never the whole bank.
const CURRENT = `(q.updated_at <= k.updated_at OR k.content_hash = ${HASH})`;
const RETRY_HOURS_MAX = 24 * 7;
// How sure an AI must be before its different answer is flagged for staff.
const SURE = 0.85;

/**
 * For these question ids: the saved answer if it is still current, and each
 * question's fingerprint (needed to save a new answer).
 * @returns Map id → { hash, answer, confidence }  (answer null when not known)
 */
async function lookup(ids) {
  if (!ids.length) return new Map();
  const [rows] = await sequelize.query(
    `SELECT q.id, ${HASH} AS hash,
            CASE WHEN ${CURRENT} THEN k.answer END AS answer,
            CASE WHEN ${CURRENT} THEN k.confidence END AS confidence,
            (${CURRENT} AND k.answer IS NULL AND k.next_try_at > NOW()) AS resting
       FROM quiz_questions q
       LEFT JOIN quiz_bot_knowledge k ON k.question_id = q.id
      WHERE q.id IN (:ids)`,
    { replacements: { ids } }
  );
  return new Map(rows.map((r) => [r.id, { hash: r.hash, answer: r.answer || null, confidence: r.confidence == null ? null : Number(r.confidence), resting: Boolean(r.resting) }]));
}

/**
 * Active questions that still need asking: never asked, edited since, or due
 * a retry. Most-used first, so the questions players actually see come first.
 */
async function pending(limit) {
  const [rows] = await sequelize.query(
    `SELECT q.id, q.question_text AS "questionText", q.options, ${HASH} AS hash
       FROM quiz_questions q
       LEFT JOIN quiz_bot_knowledge k ON k.question_id = q.id
      WHERE q.is_active = true
        AND (k.question_id IS NULL
             OR (q.updated_at > k.updated_at AND k.content_hash <> ${HASH})
             OR (k.answer IS NULL AND (k.next_try_at IS NULL OR k.next_try_at <= NOW())))
      ORDER BY (k.question_id IS NULL) DESC, q.usage_count DESC NULLS LAST, q.id
      LIMIT :limit`,
    { replacements: { limit } }
  );
  return rows;
}

/**
 * Save what one request taught us.
 * @param asked   [{ id, hash }] in the order asked
 * @param result  { lane, answers: Map index → { answer, confidence } }
 * A question the AI skipped or answered with nonsense is tried again later,
 * waiting longer each time (2, 4, 8 hours... up to a week).
 */
async function save(asked, result) {
  const values = [];
  const replacements = { lane: result.lane, maxHours: RETRY_HOURS_MAX };
  asked.forEach((q, i) => {
    const got = result.answers.get(i);
    replacements[`id${i}`] = q.id;
    replacements[`h${i}`] = q.hash;
    replacements[`a${i}`] = got ? got.answer : null;
    replacements[`c${i}`] = got ? got.confidence : null;
    values.push(`(CAST(:id${i} AS UUID), :h${i}, CAST(:a${i} AS VARCHAR(1)), CAST(:c${i} AS REAL))`);
  });
  if (!values.length) return;
  await sequelize.query(
    `INSERT INTO quiz_bot_knowledge AS k (question_id, content_hash, answer, confidence, lane, attempts, next_try_at, updated_at)
     SELECT v.id, v.hash, v.answer, v.confidence, :lane,
            CASE WHEN v.answer IS NULL THEN 1 ELSE 0 END,
            CASE WHEN v.answer IS NULL THEN NOW() + INTERVAL '2 hours' END,
            NOW()
       FROM (VALUES ${values.join(', ')}) AS v(id, hash, answer, confidence)
       JOIN quiz_questions q ON q.id = v.id
     ON CONFLICT (question_id) DO UPDATE SET
       content_hash = EXCLUDED.content_hash,
       answer = COALESCE(EXCLUDED.answer, CASE WHEN k.content_hash = EXCLUDED.content_hash THEN k.answer END),
       confidence = CASE WHEN EXCLUDED.answer IS NOT NULL THEN EXCLUDED.confidence
                         WHEN k.content_hash = EXCLUDED.content_hash THEN k.confidence END,
       lane = CASE WHEN EXCLUDED.answer IS NOT NULL THEN EXCLUDED.lane ELSE k.lane END,
       attempts = CASE WHEN EXCLUDED.answer IS NOT NULL THEN 0 ELSE LEAST(k.attempts + 1, 30) END,
       next_try_at = CASE WHEN EXCLUDED.answer IS NOT NULL THEN NULL
                          ELSE NOW() + make_interval(hours => LEAST(:maxHours, (2 ^ LEAST(k.attempts + 1, 8))::int)) END,
       updated_at = NOW()`,
    { replacements }
  );
}

/**
 * Marks answers as checked for questions that were only used, not edited
 * (playing a question bumps its updated_at). Keeps the date check above
 * narrow. Runs when the background job is idle; at most `limit` rows at a time.
 */
async function markUnchanged(limit = 2000) {
  await sequelize.query(
    `UPDATE quiz_bot_knowledge AS k SET updated_at = NOW()
       FROM quiz_questions q
      WHERE q.id = k.question_id
        AND k.question_id IN (
          SELECT k2.question_id FROM quiz_bot_knowledge k2 JOIN quiz_questions q2 ON q2.id = k2.question_id
           WHERE q2.updated_at > k2.updated_at LIMIT :limit)
        AND k.content_hash = ${HASH}`,
    { replacements: { limit } }
  );
}

/** How much of the active question bank is ready, and how many answers disagree with ours. */
async function bankStats() {
  const [[row]] = await sequelize.query(
    `SELECT COUNT(*)::int AS active,
            COUNT(*) FILTER (WHERE k.answer IS NOT NULL AND ${CURRENT})::int AS prepared,
            COUNT(*) FILTER (WHERE k.answer IS NOT NULL AND ${CURRENT}
                               AND k.answer = LOWER(q.correct_answer))::int AS agreed,
            COUNT(*) FILTER (WHERE k.answer IS NOT NULL AND ${CURRENT}
                               AND k.answer <> LOWER(q.correct_answer) AND k.confidence >= :sure)::int AS to_check
       FROM quiz_questions q
       LEFT JOIN quiz_bot_knowledge k ON k.question_id = q.id
      WHERE q.is_active = true`,
    { replacements: { sure: SURE } }
  );
  return row;
}

/**
 * Questions where a confident AI picked a different answer from the one we
 * hold: often a typo or a wrong answer key, worth a second look by staff.
 */
async function toCheck(limit = 50) {
  const [rows] = await sequelize.query(
    `SELECT q.id, q.question_text AS "questionText", q.options, q.difficulty,
            LOWER(q.correct_answer) AS "ourAnswer", k.answer AS "aiAnswer", k.confidence, k.lane,
            c.name AS category
       FROM quiz_bot_knowledge k
       JOIN quiz_questions q ON q.id = k.question_id
       LEFT JOIN quiz_categories c ON c.id = q.category_id
      WHERE q.is_active = true AND k.answer IS NOT NULL AND ${CURRENT}
        AND k.answer <> LOWER(q.correct_answer) AND k.confidence >= :sure
      ORDER BY k.confidence DESC, k.updated_at DESC
      LIMIT :limit`,
    { replacements: { sure: SURE, limit } }
  );
  return rows;
}

module.exports = { lookup, pending, save, markUnchanged, bankStats, toCheck, SURE };
