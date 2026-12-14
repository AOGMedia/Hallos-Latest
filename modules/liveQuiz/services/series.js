const sequelize = require('../../../config/db');
const { LiveQuizError } = require('../errors');
const rules = require('../rules/series');
const { avatarUrlOf } = require('../../../utils/userAvatar');
const store = require('./store');

/**
 * Repeating shows (step 6): adding episodes to a show, the episode list, and
 * the season leaderboard. A one-off quiz is a show with one episode; adding
 * episodes turns it into a series. Each new episode starts as a draft with the
 * same settings and rewards, and no questions: the host fills them in and
 * sends each one for review.
 */

const { select, run } = store;

/** Every episode of a show, oldest first. */
const episodesOf = (showId, transaction) =>
  select(
    `SELECT e.id, e.number, e.status, e.starts_at, e.price_points,
            (SELECT COUNT(*)::int FROM live_quiz_episode_questions q WHERE q.episode_id = e.id) AS question_count
       FROM live_quiz_episodes e WHERE e.show_id = :showId ORDER BY e.number, e.created_at`,
    { showId },
    transaction
  );

/** Whether the show's shared details are approved (any episode approved or later). */
const sharedLocked = (episodes, exceptId) => episodes.some((e) => e.id !== exceptId && rules.APPROVED_OR_LATER.includes(e.status));

/** The series block on the host's quiz: its episodes and whether the shared details are locked. */
async function seriesOf(row, transaction) {
  const episodes = await episodesOf(row.show_id, transaction);
  return {
    showId: row.show_id,
    number: row.number,
    isSeries: row.schedule === 'series' || episodes.length > 1,
    sharedLocked: sharedLocked(episodes, row.id),
    episodesMax: rules.EPISODES_MAX,
    episodes: episodes.map((e) => ({
      id: e.id,
      number: e.number,
      status: e.status,
      startsAt: e.starts_at,
      questionCount: e.question_count,
    })),
  };
}

/**
 * Adds `count` draft episodes after the show's latest one, `every` apart.
 * Copies this episode's settings and rewards (not its questions).
 */
async function addEpisodes(user, episodeId, body) {
  store.assertReady();
  return sequelize.transaction(async (transaction) => {
    const row = await store.loadEpisode(episodeId, { transaction, lock: true });
    if (row.host_id !== user.id) throw store.notFound();
    if (['rejected', 'cancelled'].includes(row.status)) throw new LiveQuizError(409, 'This quiz is closed. Start a new one instead.');
    // One add at a time per show, so two taps can't both take the last places.
    await select('SELECT id FROM live_quiz_shows WHERE id = :showId FOR UPDATE', { showId: row.show_id }, transaction);
    const existing = await episodesOf(row.show_id, transaction);
    const pattern = rules.cleanPattern(body, existing.length);
    const latest = existing.map((e) => e.starts_at).filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] ?? row.starts_at;
    const starts = rules.nextStarts(latest, pattern);
    const rewards = await select('SELECT kind, position, points FROM live_quiz_rewards WHERE episode_id = :id', { id: row.id }, transaction);
    let number = Math.max(...existing.map((e) => Number(e.number) || 1));

    const created = [];
    for (const startsAt of starts) {
      number += 1;
      const [episode] = await select(
        `INSERT INTO live_quiz_episodes
           (show_id, number, starts_at, duration_minutes, max_contestants, price_points, points_easy, points_medium, points_hard, answer_seconds, turn_mode)
         VALUES (:showId, :number, :startsAt, :duration, :max, :price, :easy, :medium, :hard, :answerSeconds, :turnMode)
         RETURNING id`,
        {
          showId: row.show_id,
          number,
          startsAt,
          duration: row.duration_minutes,
          max: row.max_contestants,
          price: row.price_points,
          easy: row.points_easy,
          medium: row.points_medium,
          hard: row.points_hard,
          answerSeconds: row.answer_seconds,
          turnMode: row.turn_mode,
        },
        transaction
      );
      for (const r of rewards) {
        await run(
          'INSERT INTO live_quiz_rewards (episode_id, kind, position, points) VALUES (:episodeId, :kind, :position, :points)',
          { episodeId: episode.id, kind: r.kind, position: r.position, points: r.points },
          transaction
        );
      }
      await store.logActivity(episode.id, user.id, 'created', { from: row.id, number }, transaction);
      created.push(episode.id);
    }
    await run("UPDATE live_quiz_shows SET schedule = 'series', updated_at = NOW() WHERE id = :showId", { showId: row.show_id }, transaction);
    await store.logActivity(row.id, user.id, 'episodes_added', { count: created.length, every: pattern.every }, transaction);
    return { created, series: await seriesOf({ ...row, schedule: 'series' }, transaction) };
  });
}

/**
 * The season so far: points across the show's ended episodes. Test
 * registrations don't count. Returns the top `limit` and the caller's own row.
 */
async function season(showId, userId, { limit = 20 } = {}) {
  const rows = await select(
    `SELECT sc.user_id, u.firstname, u.lastname, u.social_links,
            SUM(sc.points)::int AS points, SUM(sc.correct)::int AS correct, SUM(sc.answer_ms)::bigint AS answer_ms,
            COUNT(DISTINCT sc.episode_id)::int AS episodes, MIN(r.created_at) AS first_at
       FROM live_quiz_scores sc
       JOIN live_quiz_episodes e ON e.id = sc.episode_id AND e.status = 'ended'
       JOIN live_quiz_registrations r ON r.episode_id = sc.episode_id AND r.user_id = sc.user_id AND NOT r.is_test
       LEFT JOIN "Users" u ON u.id = sc.user_id
      WHERE e.show_id = :showId
      GROUP BY sc.user_id, u.firstname, u.lastname, u.social_links`,
    { showId }
  );
  const [{ ended }] = await select("SELECT COUNT(*)::int AS ended FROM live_quiz_episodes WHERE show_id = :showId AND status = 'ended'", { showId });
  const standings = rules.seasonStandings(
    rows.map((r) => ({
      userId: Number(r.user_id),
      name: [r.firstname, r.lastname].filter(Boolean).join(' ') || 'Player',
      avatarUrl: avatarUrlOf({ socialLinks: r.social_links }),
      points: Number(r.points),
      correct: Number(r.correct),
      answerMs: Number(r.answer_ms),
      episodes: Number(r.episodes),
      firstAt: r.first_at,
    }))
  );
  return {
    episodesPlayed: ended,
    people: standings.slice(0, limit),
    me: userId ? standings.find((s) => s.userId === userId) ?? null : null,
  };
}

module.exports = { seriesOf, addEpisodes, season, episodesOf, sharedLocked };
