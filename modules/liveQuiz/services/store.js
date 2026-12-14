const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const sequelize = require('../../../config/db');
const { LiveQuizError, unavailable } = require('../errors');
const { isReady } = require('../storage/ensureTables');
const { isUuid } = require('./taxonomy');
const { rewardPoints } = require('../rules/quizClass');

/**
 * Reading and writing one quiz class (an episode with its show, teams,
 * questions and rewards). Shared by the host's builder and the staff review.
 * No rules here: callers decide what is allowed, this only stores it.
 */
const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const run = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

const assertReady = () => {
  if (!isReady()) throw unavailable();
};

const notFound = () => new LiveQuizError(404, 'That quiz class no longer exists.');

const SELECT_EPISODE = `
  SELECT e.*, s.host_id, s.title, s.description, s.cover_url, s.kind, s.schedule, s.currency,
         s.sponsor_name, s.sponsor_logo_url, s.sponsor_url, s.poster_style, s.poster_hide_title
    FROM live_quiz_episodes e
    JOIN live_quiz_shows s ON s.id = e.show_id`;

/** The episode row with its show's fields, or a 404. `lock` locks the episode row. */
async function loadEpisode(id, { transaction, lock = false } = {}) {
  assertReady();
  if (!isUuid(id)) throw notFound();
  const [row] = await select(`${SELECT_EPISODE} WHERE e.id = :id ${lock ? 'FOR UPDATE OF e' : ''}`, { id }, transaction);
  if (!row) throw notFound();
  return row;
}

async function loadChildren(row, transaction) {
  const [teams, questions, rewards] = await Promise.all([
    select('SELECT * FROM live_quiz_teams WHERE show_id = :showId ORDER BY position', { showId: row.show_id }, transaction),
    select('SELECT * FROM live_quiz_episode_questions WHERE episode_id = :id ORDER BY position', { id: row.id }, transaction),
    select('SELECT * FROM live_quiz_rewards WHERE episode_id = :id ORDER BY kind, position', { id: row.id }, transaction),
  ]);
  return { teams, questions, rewards };
}

const num = (value) => (value == null ? 0 : Number(value));

/** The card's look from a row with the show's poster columns. */
const posterOf = (row) => ({ style: row.poster_style || 'auto', hideTitle: Boolean(row.poster_hide_title) });

/** The stored quiz in the same shape cleanDraft returns, for rule checks and comparisons. */
function toDraft(row, { teams, questions, rewards }) {
  return {
    title: row.title,
    description: row.description,
    coverUrl: row.cover_url,
    poster: posterOf(row),
    kind: row.kind,
    currency: row.currency,
    sponsor: row.sponsor_name ? { name: row.sponsor_name, logoUrl: row.sponsor_logo_url, url: row.sponsor_url } : null,
    startsAt: row.starts_at ? new Date(row.starts_at) : null,
    durationMinutes: row.duration_minutes,
    maxContestants: row.max_contestants,
    pricePoints: num(row.price_points),
    points: { easy: row.points_easy, medium: row.points_medium, hard: row.points_hard },
    answerSeconds: row.answer_seconds,
    turnMode: row.turn_mode,
    teams: teams.map((t) => ({ name: t.name, badge: t.badge, colour: t.colour, cap: t.cap })),
    questions: questions.map((q) => ({
      source: q.source,
      poolQuestionId: q.pool_question_id,
      text: q.text,
      options: q.options,
      correctIndex: q.correct_index,
      difficulty: q.difficulty,
      categoryId: q.category_id,
      subjectId: q.subject_id,
      topicId: q.topic_id,
      seconds: q.seconds,
    })),
    rewards: {
      positions: rewards.filter((r) => r.kind === 'position').map((r) => num(r.points)),
      perCorrect: num(rewards.find((r) => r.kind === 'per_correct')?.points),
      teamPool: num(rewards.find((r) => r.kind === 'team_pool')?.points),
    },
  };
}

/** What the API returns for one quiz class. */
function toApi(row, children, extra = {}) {
  const draft = toDraft(row, children);
  return {
    id: row.id,
    showId: row.show_id,
    number: row.number,
    status: row.status,
    hostId: row.host_id,
    schedule: row.schedule,
    ...draft,
    teams: children.teams.map((t) => ({ id: t.id, name: t.name, badge: t.badge, colour: t.colour, cap: t.cap })),
    questions: children.questions.map((q, i) => ({ id: q.id, ...draft.questions[i] })),
    rewardPoints: rewardPoints(draft.rewards, draft.questions.length, draft.kind),
    version: row.version,
    review: {
      reason: row.review_reason,
      notes: Array.isArray(row.review_notes) ? row.review_notes : [],
      reviewedAt: row.reviewed_at,
    },
    submittedAt: row.submitted_at,
    cancelledAt: row.cancelled_at,
    cancelReason: row.cancel_reason,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...extra,
  };
}

/** A short summary for lists. */
const toSummary = (row) => ({
  id: row.id,
  status: row.status,
  title: row.title,
  coverUrl: row.cover_url,
  kind: row.kind,
  currency: row.currency,
  startsAt: row.starts_at,
  pricePoints: num(row.price_points),
  questionCount: Number(row.question_count ?? 0),
  rewardPoints: num(row.reward_points),
  // For the host's cards: the card style, and how full the quiz is.
  poster: posterOf(row),
  maxContestants: Number(row.max_contestants ?? 0),
  registered: Number(row.registered ?? 0),
  archivedAt: row.archived_at ?? null,
  submittedAt: row.submitted_at,
  updatedAt: row.updated_at,
  version: row.version,
  // Series: which episode this is (absent from older queries).
  ...(row.schedule === 'series' ? { showId: row.show_id, episode: Number(row.number) } : {}),
});

const joinToken = () => crypto.randomBytes(12).toString('base64url');

/** Creates an empty show with one draft episode; returns the episode id. */
async function createShow(hostId, draft, transaction) {
  const [show] = await select(
    `INSERT INTO live_quiz_shows (host_id, title, currency, kind) VALUES (:hostId, :title, :currency, :kind) RETURNING id`,
    { hostId, title: draft.title, currency: draft.currency, kind: draft.kind },
    transaction
  );
  const [episode] = await select('INSERT INTO live_quiz_episodes (show_id) VALUES (:showId) RETURNING id', { showId: show.id }, transaction);
  return episode.id;
}

/**
 * Stores a cleaned draft over the current one: show fields, episode fields,
 * teams (kept in place so join links survive), questions and rewards.
 * Bumps the version. The caller has locked the episode.
 */
async function writeDraft(row, draft, transaction) {
  await run(
    `UPDATE live_quiz_shows
        SET title = :title, description = :description, cover_url = :coverUrl, kind = :kind, currency = :currency,
            sponsor_name = :sponsorName, sponsor_logo_url = :sponsorLogoUrl, sponsor_url = :sponsorUrl,
            poster_style = CASE WHEN :posterGiven THEN :posterStyle ELSE poster_style END,
            poster_hide_title = CASE WHEN :posterGiven THEN :posterHideTitle ELSE poster_hide_title END,
            updated_at = NOW()
      WHERE id = :showId`,
    {
      showId: row.show_id,
      title: draft.title,
      description: draft.description,
      coverUrl: draft.coverUrl,
      kind: draft.kind,
      currency: draft.currency,
      sponsorName: draft.sponsor?.name ?? null,
      sponsorLogoUrl: draft.sponsor?.logoUrl ?? null,
      sponsorUrl: draft.sponsor?.url ?? null,
      // Saves that don't mention the card (older builds) keep the stored look.
      posterGiven: Boolean(draft.poster),
      posterStyle: draft.poster && draft.poster.style !== 'auto' ? draft.poster.style : null,
      posterHideTitle: Boolean(draft.poster?.hideTitle),
    },
    transaction
  );
  await run(
    `UPDATE live_quiz_episodes
        SET starts_at = :startsAt, duration_minutes = :durationMinutes, max_contestants = :maxContestants,
            price_points = :pricePoints, points_easy = :easy, points_medium = :medium, points_hard = :hard,
            answer_seconds = :answerSeconds, turn_mode = :turnMode, version = version + 1, updated_at = NOW()
      WHERE id = :id`,
    {
      id: row.id,
      startsAt: draft.startsAt,
      durationMinutes: draft.durationMinutes,
      maxContestants: draft.maxContestants,
      pricePoints: draft.pricePoints,
      ...draft.points,
      answerSeconds: draft.answerSeconds,
      turnMode: draft.turnMode,
    },
    transaction
  );
  await writeTeams(row.show_id, draft.teams, transaction);
  await writeQuestions(row.id, draft.questions, transaction);
  await writeRewards(row.id, draft.rewards, draft.kind, transaction);
}

async function writeTeams(showId, teams, transaction) {
  const existing = await select('SELECT id, position FROM live_quiz_teams WHERE show_id = :showId ORDER BY position', { showId }, transaction);
  // Free the names first, so swapping two team names can't trip the unique index.
  await run("UPDATE live_quiz_teams SET name = '~' || id::text WHERE show_id = :showId", { showId }, transaction);
  for (let i = 0; i < teams.length; i += 1) {
    const team = teams[i];
    const replacements = { showId, position: i + 1, name: team.name, badge: team.badge, colour: team.colour, cap: team.cap };
    if (existing[i]) {
      await run(
        'UPDATE live_quiz_teams SET position = :position, name = :name, badge = :badge, colour = :colour, cap = :cap WHERE id = :id',
        { ...replacements, id: existing[i].id },
        transaction
      );
    } else {
      await run(
        `INSERT INTO live_quiz_teams (show_id, position, name, badge, colour, cap, join_token)
         VALUES (:showId, :position, :name, :badge, :colour, :cap, :token)`,
        { ...replacements, token: joinToken() },
        transaction
      );
    }
  }
  const extra = existing.slice(teams.length).map((t) => t.id);
  if (extra.length) await run('DELETE FROM live_quiz_teams WHERE id IN (:extra)', { extra }, transaction);
}

async function writeQuestions(episodeId, questions, transaction) {
  await run('DELETE FROM live_quiz_episode_questions WHERE episode_id = :episodeId', { episodeId }, transaction);
  if (!questions.length) return;
  const values = [];
  const replacements = { episodeId };
  questions.forEach((q, i) => {
    values.push(
      `(:episodeId, ${i + 1}, :source${i}, :pool${i}, :text${i}, CAST(:options${i} AS JSONB), :correct${i}, :difficulty${i}, :category${i}, :subject${i}, :topic${i}, :seconds${i})`
    );
    Object.assign(replacements, {
      [`source${i}`]: q.source,
      [`pool${i}`]: q.poolQuestionId,
      [`text${i}`]: q.text,
      [`options${i}`]: JSON.stringify(q.options),
      [`correct${i}`]: q.correctIndex,
      [`difficulty${i}`]: q.difficulty,
      [`category${i}`]: q.categoryId,
      [`subject${i}`]: q.subjectId,
      [`topic${i}`]: q.topicId,
      [`seconds${i}`]: q.seconds,
    });
  });
  await run(
    `INSERT INTO live_quiz_episode_questions
       (episode_id, position, source, pool_question_id, text, options, correct_index, difficulty, category_id, subject_id, topic_id, seconds)
     VALUES ${values.join(', ')}`,
    replacements,
    transaction
  );
}

async function writeRewards(episodeId, rewards, kind, transaction) {
  await run('DELETE FROM live_quiz_rewards WHERE episode_id = :episodeId', { episodeId }, transaction);
  const rows = rewards.positions.map((points, i) => ({ kind: 'position', position: i + 1, points }));
  if (rewards.perCorrect > 0) rows.push({ kind: 'per_correct', position: 0, points: rewards.perCorrect });
  if (kind === 'competition' && rewards.teamPool > 0) rows.push({ kind: 'team_pool', position: 0, points: rewards.teamPool });
  for (const r of rows.filter((x) => x.points > 0)) {
    await run(
      'INSERT INTO live_quiz_rewards (episode_id, kind, position, points) VALUES (:episodeId, :kind, :position, :points)',
      { episodeId, ...r },
      transaction
    );
  }
}

/** Changes the status and any of the review/cancel columns given. */
async function setStatus(id, status, fields = {}, transaction) {
  const allowed = {
    reviewReason: 'review_reason',
    reviewNotes: 'review_notes',
    submittedAt: 'submitted_at',
    reviewedAt: 'reviewed_at',
    reviewedBy: 'reviewed_by',
    cancelledAt: 'cancelled_at',
    cancelReason: 'cancel_reason',
  };
  const sets = ['status = :status', 'version = version + 1', 'updated_at = NOW()'];
  const replacements = { id, status };
  for (const [key, column] of Object.entries(allowed)) {
    if (!(key in fields)) continue;
    sets.push(key === 'reviewNotes' ? `${column} = CAST(:${key} AS JSONB)` : `${column} = :${key}`);
    replacements[key] = key === 'reviewNotes' ? JSON.stringify(fields[key] ?? []) : fields[key];
  }
  await run(`UPDATE live_quiz_episodes SET ${sets.join(', ')} WHERE id = :id`, replacements, transaction);
}

async function logActivity(episodeId, actorId, action, details = {}, transaction) {
  await run(
    'INSERT INTO live_quiz_activity (episode_id, actor_id, action, details) VALUES (:episodeId, :actorId, :action, CAST(:details AS JSONB))',
    { episodeId, actorId: actorId ?? null, action, details: JSON.stringify(details) },
    transaction
  );
}

async function activityOf(episodeId) {
  const rows = await select(
    `SELECT a.id, a.action, a.details, a.created_at, a.actor_id, u.firstname, u.lastname
       FROM live_quiz_activity a LEFT JOIN "Users" u ON u.id = a.actor_id
      WHERE a.episode_id = :episodeId ORDER BY a.created_at DESC, a.id DESC LIMIT 100`,
    { episodeId }
  );
  return rows.map((r) => ({
    id: Number(r.id),
    action: r.action,
    details: r.details,
    at: r.created_at,
    actor: r.actor_id ? { id: r.actor_id, name: [r.firstname, r.lastname].filter(Boolean).join(' ') || 'Someone' } : null,
  }));
}

/** List query pieces: how many questions and reward points each episode has. */
const SUMMARY_COLUMNS = `
  e.id, e.status, e.starts_at, e.price_points, e.submitted_at, e.updated_at, e.version, e.show_id, e.number,
  e.max_contestants, e.archived_at, s.title, s.cover_url, s.kind, s.currency, s.host_id, s.schedule, s.poster_style, s.poster_hide_title,
  (SELECT COUNT(*) FROM live_quiz_episode_questions q WHERE q.episode_id = e.id) AS question_count,
  (SELECT COUNT(*) FROM live_quiz_registrations g WHERE g.episode_id = e.id AND g.status = 'confirmed') AS registered,
  (SELECT COALESCE(SUM(CASE WHEN r.kind = 'per_correct'
                            THEN r.points * (SELECT COUNT(*) FROM live_quiz_episode_questions q2 WHERE q2.episode_id = e.id)
                            ELSE r.points END), 0)
     FROM live_quiz_rewards r WHERE r.episode_id = e.id) AS reward_points`;

module.exports = {
  select, run, assertReady, notFound, loadEpisode, loadChildren, posterOf, toDraft, toApi, toSummary,
  createShow, writeDraft, setStatus, logActivity, activityOf, SUMMARY_COLUMNS,
};
