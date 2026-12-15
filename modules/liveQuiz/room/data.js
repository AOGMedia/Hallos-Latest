const { avatarUrlOf } = require('../../../utils/userAvatar');
const store = require('../services/store');

/**
 * Reading and writing the quiz room's rows. No rules here: the game and room
 * services decide what is allowed. Locking order, everywhere: episode, then
 * round, then hands/attempts/scores.
 */
const { select, run } = store;

const nameOf = (r) => [r.firstname, r.lastname].filter(Boolean).join(' ') || `User ${r.user_id ?? r.id}`;

async function person(userId, transaction) {
  const [row] = await select('SELECT id, firstname, lastname, social_links FROM "Users" WHERE id = :userId', { userId }, transaction);
  return row ? { id: row.id, name: nameOf(row), avatarUrl: avatarUrlOf({ socialLinks: row.social_links }) } : { id: userId, name: `User ${userId}`, avatarUrl: null };
}

async function registrationOf(episodeId, userId, transaction) {
  const [row] = await select(
    'SELECT id, status, team_id, confirmed_at FROM live_quiz_registrations WHERE episode_id = :episodeId AND user_id = :userId',
    { episodeId, userId },
    transaction
  );
  return row ?? null;
}

async function memberOf(episodeId, userId, transaction) {
  const [row] = await select('SELECT * FROM live_quiz_room_members WHERE episode_id = :episodeId AND user_id = :userId', { episodeId, userId }, transaction);
  return row ?? null;
}

/** Records a join (or rejoin). `seat` replaces the contestant's device. */
async function upsertMember(episodeId, userId, { seat = null } = {}, transaction) {
  const [row] = await select(
    `INSERT INTO live_quiz_room_members (episode_id, user_id, seat) VALUES (:episodeId, :userId, :seat)
     ON CONFLICT (episode_id, user_id) DO UPDATE SET seat = COALESCE(EXCLUDED.seat, live_quiz_room_members.seat), last_seen_at = NOW()
     RETURNING *`,
    { episodeId, userId, seat },
    transaction
  );
  return row;
}

/** Sets co-host, chat mute or removed for someone (adding their row if needed). */
async function setMember(episodeId, userId, fields, transaction) {
  const columns = { cohost: 'cohost', chatMuted: 'chat_muted', removed: 'removed' };
  const keys = Object.keys(fields).filter((k) => columns[k]);
  await run(
    `INSERT INTO live_quiz_room_members (episode_id, user_id) VALUES (:episodeId, :userId) ON CONFLICT (episode_id, user_id) DO NOTHING`,
    { episodeId, userId },
    transaction
  );
  await run(
    `UPDATE live_quiz_room_members SET ${keys.map((k) => `${columns[k]} = :${k}`).join(', ')} WHERE episode_id = :episodeId AND user_id = :userId`,
    { episodeId, userId, ...fields },
    transaction
  );
}

/** Contestants who have come into the room to play (registered, with a seat, not removed or made co-host). */
async function playersJoined(episodeId, transaction) {
  const [{ count }] = await select(
    `SELECT COUNT(*)::int AS count FROM live_quiz_room_members m
       JOIN live_quiz_registrations r ON r.episode_id = m.episode_id AND r.user_id = m.user_id AND r.status = 'confirmed'
      WHERE m.episode_id = :episodeId AND m.seat IS NOT NULL AND NOT m.removed AND NOT m.cohost`,
    { episodeId },
    transaction
  );
  return count;
}

const touchMember = (episodeId, userId) =>
  run('UPDATE live_quiz_room_members SET last_seen_at = NOW() WHERE episode_id = :episodeId AND user_id = :userId', { episodeId, userId });

async function cohostsOf(episodeId, transaction) {
  return select(
    `SELECT m.user_id, m.last_seen_at, u.firstname, u.lastname FROM live_quiz_room_members m
       LEFT JOIN "Users" u ON u.id = m.user_id WHERE m.episode_id = :episodeId AND m.cohost ORDER BY m.joined_at`,
    { episodeId },
    transaction
  );
}

const mutedOf = (episodeId) =>
  select('SELECT user_id FROM live_quiz_room_members WHERE episode_id = :episodeId AND chat_muted', { episodeId }).then((rows) => rows.map((r) => r.user_id));

async function activeRound(episodeId, { transaction, lock = false } = {}) {
  const [row] = await select(
    `SELECT * FROM live_quiz_rounds WHERE episode_id = :episodeId AND status IN ('open', 'answering') ${lock ? 'FOR UPDATE' : ''}`,
    { episodeId },
    transaction
  );
  return row ?? null;
}

async function latestRound(episodeId, transaction) {
  const [row] = await select('SELECT * FROM live_quiz_rounds WHERE episode_id = :episodeId ORDER BY number DESC LIMIT 1', { episodeId }, transaction);
  return row ?? null;
}

async function roundById(roundId, { transaction, lock = false } = {}) {
  const [row] = await select(`SELECT * FROM live_quiz_rounds WHERE id = :roundId ${lock ? 'FOR UPDATE' : ''}`, { roundId }, transaction);
  return row ?? null;
}

async function questionById(questionId, transaction) {
  const [row] = await select('SELECT * FROM live_quiz_episode_questions WHERE id = :questionId', { questionId }, transaction);
  return row ?? null;
}

/** The first question not played yet (by position), or a chosen unplayed one. */
async function nextQuestion(episodeId, questionId = null, transaction) {
  const [row] = await select(
    `SELECT q.* FROM live_quiz_episode_questions q
      WHERE q.episode_id = :episodeId ${questionId ? 'AND q.id = :questionId' : ''}
        AND NOT EXISTS (SELECT 1 FROM live_quiz_rounds r WHERE r.episode_id = q.episode_id AND r.question_id = q.id)
      ORDER BY q.position LIMIT 1`,
    { episodeId, questionId },
    transaction
  );
  return row ?? null;
}

async function progress(episodeId, transaction) {
  const [row] = await select(
    `SELECT (SELECT COUNT(*)::int FROM live_quiz_episode_questions WHERE episode_id = :episodeId) AS total,
            (SELECT COUNT(*)::int FROM live_quiz_rounds WHERE episode_id = :episodeId AND status IN ('won', 'timed_out', 'skipped')) AS played,
            (SELECT COUNT(*)::int FROM live_quiz_rounds WHERE episode_id = :episodeId) AS pushed`,
    { episodeId },
    transaction
  );
  return row;
}

/** The raised-hands queue, in arrival order. */
async function handsOf(roundId, { limit = 50, transaction } = {}) {
  const rows = await select(
    `SELECT h.user_id, h.team_id, h.raised_at, u.firstname, u.lastname,
            COUNT(*) OVER ()::int AS total
       FROM live_quiz_hands h LEFT JOIN "Users" u ON u.id = h.user_id
      WHERE h.round_id = :roundId AND h.state = 'up'
      ORDER BY h.raised_at, h.user_id LIMIT :limit`,
    { roundId, limit },
    transaction
  );
  return { total: rows[0]?.total ?? 0, queue: rows.map((r) => ({ userId: r.user_id, name: nameOf(r), teamId: r.team_id, raisedAt: r.raised_at })) };
}

async function handOf(roundId, userId, { transaction, lock = false } = {}) {
  const [row] = await select(`SELECT * FROM live_quiz_hands WHERE round_id = :roundId AND user_id = :userId ${lock ? 'FOR UPDATE' : ''}`, { roundId, userId }, transaction);
  return row ?? null;
}

async function attemptOf(roundId, userId, transaction) {
  const [row] = await select('SELECT * FROM live_quiz_attempts WHERE round_id = :roundId AND user_id = :userId', { roundId, userId }, transaction);
  return row ?? null;
}

/** Every confirmed contestant with their score (zeros before they answer). */
async function standings(episodeId, transaction) {
  const rows = await select(
    `SELECT r.user_id, r.team_id, r.confirmed_at, u.firstname, u.lastname, u.social_links,
            COALESCE(s.answered, 0) AS answered, COALESCE(s.correct, 0) AS correct,
            COALESCE(s.points, 0) AS points, COALESCE(s.answer_ms, 0) AS answer_ms
       FROM live_quiz_registrations r
       LEFT JOIN live_quiz_scores s ON s.episode_id = r.episode_id AND s.user_id = r.user_id
       LEFT JOIN "Users" u ON u.id = r.user_id
      WHERE r.episode_id = :episodeId AND r.status = 'confirmed'`,
    { episodeId },
    transaction
  );
  return rows.map((r) => ({
    userId: r.user_id,
    name: nameOf(r),
    avatarUrl: avatarUrlOf({ socialLinks: r.social_links }),
    teamId: r.team_id,
    answered: Number(r.answered),
    correct: Number(r.correct),
    points: Number(r.points),
    answerMs: Number(r.answer_ms),
    registeredAt: r.confirmed_at,
  }));
}

const teamsOf = (showId, transaction) =>
  select('SELECT id, name, badge, colour, position FROM live_quiz_teams WHERE show_id = :showId ORDER BY position', { showId }, transaction);

/** Adds one answer to the contestant's running totals (same transaction as the answer). */
const addScore = ({ episodeId, userId, teamId, correct, points, answerMs }, transaction) =>
  run(
    `INSERT INTO live_quiz_scores (episode_id, user_id, team_id, answered, correct, points, answer_ms)
     VALUES (:episodeId, :userId, :teamId, 1, :correct, :points, :answerMs)
     ON CONFLICT (episode_id, user_id) DO UPDATE SET
       answered = live_quiz_scores.answered + 1,
       correct = live_quiz_scores.correct + EXCLUDED.correct,
       points = live_quiz_scores.points + EXCLUDED.points,
       answer_ms = live_quiz_scores.answer_ms + EXCLUDED.answer_ms,
       updated_at = NOW()`,
    { episodeId, userId, teamId: teamId ?? null, correct: correct ? 1 : 0, points, answerMs },
    transaction
  );

/** Changes episode live columns. */
function setLive(episodeId, fields, transaction) {
  const columns = {
    status: 'status',
    callId: 'call_id',
    liveAt: 'live_at',
    endedAt: 'ended_at',
    endReason: 'end_reason',
    pausedAt: 'paused_at',
    pauseReason: 'pause_reason',
    hostSeenAt: 'host_seen_at',
    slowModeSeconds: 'slow_mode_seconds',
  };
  const keys = Object.keys(fields).filter((k) => columns[k]);
  const sets = keys.map((k) => `${columns[k]} = :${k}`);
  if (fields.status) sets.push('version = version + 1');
  sets.push('updated_at = NOW()');
  return run(`UPDATE live_quiz_episodes SET ${sets.join(', ')} WHERE id = :episodeId`, { episodeId, ...fields }, transaction);
}

module.exports = {
  person,
  registrationOf,
  memberOf,
  upsertMember,
  setMember,
  touchMember,
  playersJoined,
  cohostsOf,
  mutedOf,
  activeRound,
  latestRound,
  roundById,
  questionById,
  nextQuestion,
  progress,
  handsOf,
  handOf,
  attemptOf,
  standings,
  teamsOf,
  addScore,
  setLive,
  nameOf,
};
