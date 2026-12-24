const { setting } = require('../settings');
const { canHost } = require('../access');
const { LiveQuizError } = require('../errors');
const { avatarUrlOf } = require('../../../utils/userAvatar');
const store = require('./store');
const registrations = require('./registrations');
const { isUuid } = require('./taxonomy');
const { minorPerPoint } = require('../limits');
const { CURRENCIES, feeFor, cardProblem } = require('../rules/registration');

/**
 * What contestants (and visitors) see: upcoming quiz classes and each quiz's
 * page. Never the questions or answers. While "Quiz classes open to everyone"
 * is off, only staff see any of it (everyone else gets an empty list or 404),
 * so the team can try it on the live site before launch.
 */

/** Whether this person (or a visitor, when `user` is null) can see quiz classes now. */
async function canSee(user) {
  if (setting('enabled') === true) return true;
  return user ? canHost(user) : false;
}

const PUBLIC_STATUSES = ['open', 'live', 'ended', 'cancelled'];

const COLUMNS = `
  e.id, e.status, e.starts_at, e.duration_minutes, e.max_contestants, e.price_points, e.number, s.schedule,
  s.id AS show_id, s.title, s.description, s.cover_url, s.poster_style, s.poster_hide_title, s.kind, s.currency, s.sponsor_name, s.sponsor_logo_url, s.sponsor_url,
  s.host_id, u.firstname AS host_firstname, u.lastname AS host_lastname, u.social_links AS host_social_links,
  (SELECT COUNT(*)::int FROM live_quiz_registrations r WHERE r.episode_id = e.id AND r.status = 'confirmed') AS registered,
  (SELECT COUNT(*)::int FROM live_quiz_episode_questions q WHERE q.episode_id = e.id) AS question_count,
  (SELECT COALESCE(SUM(CASE WHEN w.kind = 'position' THEN w.points
                            WHEN w.kind = 'team_pool' AND s.kind = 'competition' THEN w.points
                            ELSE 0 END), 0)
     + COALESCE(MAX(CASE WHEN w.kind = 'per_correct' THEN w.points END), 0)
       * (SELECT COUNT(*) FROM live_quiz_episode_questions q2 WHERE q2.episode_id = e.id)
     FROM live_quiz_rewards w WHERE w.episode_id = e.id) AS reward_points`;

const FROM = `
  FROM live_quiz_episodes e
  JOIN live_quiz_shows s ON s.id = e.show_id
  LEFT JOIN "Users" u ON u.id = s.host_id`;

const num = (v) => (v == null ? 0 : Number(v));

/** { NGN, USD } entry fees, plus whether a card can pay each (Stripe's dollar minimum). */
function feesFor(pricePoints) {
  const out = {};
  for (const currency of CURRENCIES) {
    const amountMinor = feeFor(pricePoints, minorPerPoint(currency));
    out[currency] = { amount: amountMinor / 100, card: !cardProblem({ currency, amountMinor }) };
  }
  return out;
}

function toCard(row) {
  return {
    id: row.id,
    status: row.status,
    title: row.title,
    coverUrl: row.cover_url,
    poster: { style: row.poster_style || 'auto', hideTitle: Boolean(row.poster_hide_title) },
    kind: row.kind,
    currency: row.currency,
    startsAt: row.starts_at,
    durationMinutes: row.duration_minutes,
    pricePoints: num(row.price_points),
    rewardPoints: Math.round(num(row.reward_points) * 100) / 100,
    questionCount: num(row.question_count),
    registered: num(row.registered),
    maxContestants: row.max_contestants,
    host: {
      id: row.host_id,
      name: [row.host_firstname, row.host_lastname].filter(Boolean).join(' ') || 'Hallos host',
      avatarUrl: avatarUrlOf({ socialLinks: row.host_social_links }),
    },
    sponsor: row.sponsor_name ? { name: row.sponsor_name, logoUrl: row.sponsor_logo_url, url: row.sponsor_url } : null,
    // What prices and prizes are counted in (e.g. "MP" for Morgan Points).
    pointsShort: setting('currency_short'),
    // Part of a repeating show: which episode, and where the whole show is.
    series: row.schedule === 'series' ? { showId: row.show_id, episode: Number(row.number) } : null,
  };
}

/** Upcoming and live quiz classes, soonest first. */
async function list(user, { page = 1, limit = 20 } = {}) {
  store.assertReady();
  if (!(await canSee(user))) return { items: [], pagination: { page: 1, totalPages: 0, total: 0 } };
  const size = Math.min(50, Math.max(1, Number(limit) || 20));
  const current = Math.max(1, Number(page) || 1);
  const where = "WHERE (e.status = 'live' OR (e.status = 'open' AND e.starts_at > NOW()))";
  const [rows, [{ total }]] = await Promise.all([
    store.select(
      `SELECT ${COLUMNS} ${FROM} ${where} ORDER BY (e.status = 'live') DESC, e.starts_at ASC LIMIT :limit OFFSET :offset`,
      { limit: size, offset: (current - 1) * size }
    ),
    store.select(`SELECT COUNT(*)::int AS total ${FROM} ${where}`, {}),
  ]);
  return { items: rows.map(toCard), pagination: { page: current, totalPages: Math.ceil(total / size), total } };
}

/**
 * One quiz class's page. `team` is a join-link token: the page then shows that
 * team as the one being joined. Hosts can preview their own quiz at any status.
 */
async function detail(user, id, { team } = {}) {
  store.assertReady();
  if (!isUuid(id)) throw store.notFound();
  const [row] = await store.select(`SELECT ${COLUMNS}, e.points_easy, e.points_medium, e.points_hard, e.turn_mode ${FROM} WHERE e.id = :id`, { id });
  if (!row) throw store.notFound();
  const isHost = Boolean(user && row.host_id === user.id);
  if (!isHost && (!PUBLIC_STATUSES.includes(row.status) || !(await canSee(user)))) throw store.notFound();

  const [teams, rewards, mine] = await Promise.all([
    row.kind === 'competition'
      ? store.select(
          `SELECT t.id, t.name, t.badge, t.colour, t.cap, t.join_token,
                  (SELECT COUNT(*)::int FROM live_quiz_registrations r WHERE r.team_id = t.id AND r.episode_id = :id AND r.status = 'confirmed') AS members
             FROM live_quiz_teams t WHERE t.show_id = :showId ORDER BY t.position`,
          { id, showId: row.show_id }
        )
      : [],
    store.select('SELECT kind, position, points FROM live_quiz_rewards WHERE episode_id = :id ORDER BY kind, position', { id }),
    registrations.mine(user, id),
  ]);
  // Recordings the host saved and made public, once it's over.
  const replays = row.status === 'ended' ? await require('../room/recording').replaysOf(id).catch(() => []) : [];
  const joining = team ? teams.find((t) => t.join_token === team) : null;

  return {
    ...toCard(row),
    description: row.description,
    points: { easy: row.points_easy, medium: row.points_medium, hard: row.points_hard },
    turnMode: row.turn_mode,
    rewards: {
      positions: rewards.filter((r) => r.kind === 'position').map((r) => num(r.points)),
      perCorrect: num(rewards.find((r) => r.kind === 'per_correct')?.points),
      teamPool: row.kind === 'competition' ? num(rewards.find((r) => r.kind === 'team_pool')?.points) : 0,
    },
    teams: teams.map((t) => ({ id: t.id, name: t.name, badge: t.badge, colour: t.colour, cap: t.cap, members: t.members })),
    joiningTeam: joining ? { id: joining.id, name: joining.name, colour: joining.colour } : null,
    replays,
    pointsName: setting('currency_name'),
    pointsShort: setting('currency_short'),
    // The entry fee in each currency, exactly as registering charges it (null when free).
    fees: num(row.price_points) > 0 ? feesFor(row.price_points) : null,
    isHost,
    registration: mine,
  };
}

/**
 * A repeating show's page (step 6): every public episode, the season
 * leaderboard, and what joining every upcoming episode at once would cost.
 */
async function show(user, showId) {
  store.assertReady();
  if (!isUuid(showId)) throw store.notFound();
  const episodes = await store.select(`SELECT ${COLUMNS} ${FROM} WHERE e.show_id = :showId ORDER BY e.starts_at ASC NULLS LAST, e.number`, { showId });
  if (!episodes.length) throw store.notFound();
  const first = episodes[0];
  const isHost = Boolean(user && first.host_id === user.id);
  const visible = episodes.filter((e) => PUBLIC_STATUSES.includes(e.status) && e.status !== 'cancelled');
  if (!isHost && (!visible.length || !(await canSee(user)))) throw store.notFound();

  const ids = visible.map((e) => e.id);
  const [mine, teams, season] = await Promise.all([
    user && ids.length
      ? store.select(
          "SELECT episode_id FROM live_quiz_registrations WHERE user_id = :userId AND status = 'confirmed' AND episode_id IN (:ids)",
          { userId: user.id, ids }
        )
      : [],
    first.kind === 'competition'
      ? store.select('SELECT id, name, badge, colour, cap FROM live_quiz_teams WHERE show_id = :showId ORDER BY position', { showId })
      : [],
    require('./series').season(showId, user?.id ?? null),
  ]);
  const joined = new Set(mine.map((m) => m.episode_id));
  const now = Date.now();
  const upcoming = visible.filter((e) => e.status === 'open' && e.starts_at && new Date(e.starts_at).getTime() > now);
  const toJoin = upcoming.filter((e) => !joined.has(e.id) && num(e.registered) < e.max_contestants);
  const pricePoints = toJoin.reduce((sum, e) => sum + num(e.price_points), 0);

  return {
    id: showId,
    title: first.title,
    description: first.description,
    coverUrl: first.cover_url,
    kind: first.kind,
    currency: first.currency,
    host: toCard(first).host,
    sponsor: toCard(first).sponsor,
    teams: teams.map((t) => ({ id: t.id, name: t.name, badge: t.badge, colour: t.colour, cap: t.cap })),
    episodes: visible.map((e) => ({
      ...toCard(e),
      number: Number(e.number),
      registeredByMe: joined.has(e.id),
      fees: num(e.price_points) > 0 ? feesFor(e.price_points) : null,
    })),
    season,
    // "Join every upcoming episode": how many, and the total in each currency (null when all free).
    joinAll: {
      count: toJoin.length,
      pricePoints,
      fees: pricePoints > 0 ? Object.fromEntries(CURRENCIES.map((c) => [c, { amount: toJoin.reduce((s, e) => s + feeFor(e.price_points, minorPerPoint(c)), 0) / 100 }])) : null,
    },
    pointsName: setting('currency_name'),
    pointsShort: setting('currency_short'),
    isHost,
  };
}

/**
 * The people who won the most prize money in quiz classes lately, for the
 * "Last week's winners" panel on the quiz classes page. Prizes only (places,
 * correct-answer bonuses, team prizes), never a host's returned rewards or
 * entry fees. Test players never get payouts, so they never show. Names are
 * shortened to a first name and initial. Cached for a minute: every visitor
 * sees the same list.
 */
const WINNER_KINDS = ['position', 'per_correct', 'team_pool'];
const WINNERS_DAYS = 7;
const WINNERS_LIMIT = 3;
const WINNERS_TTL_MS = 60_000;
let winnersCache = { at: 0, items: null };

/** "Chioma E." from "Chioma" and "Eze". */
function shortName(first, last) {
  const f = String(first || '').trim();
  const l = String(last || '').trim();
  if (!f) return l ? `${l.slice(0, 1).toUpperCase()}.` : 'Hallos player';
  return l ? `${f} ${l.slice(0, 1).toUpperCase()}.` : f;
}

async function winners(user) {
  store.assertReady();
  const base = { days: WINNERS_DAYS, pointsShort: setting('currency_short') };
  if (!(await canSee(user))) return { ...base, items: [] };
  if (winnersCache.items && Date.now() - winnersCache.at < WINNERS_TTL_MS) return { ...base, items: winnersCache.items };

  const rows = await store.select(
    `SELECT p.user_id, u.firstname, u.lastname, u.social_links,
            SUM(p.points) AS points, COUNT(DISTINCT p.episode_id)::int AS quizzes, MIN(p.created_at) AS first_at
       FROM live_quiz_payouts p
       JOIN "Users" u ON u.id = p.user_id
      WHERE p.kind IN (:kinds) AND p.created_at >= NOW() - (:days * INTERVAL '1 day')
      GROUP BY p.user_id, u.firstname, u.lastname, u.social_links
     HAVING SUM(p.points) > 0
      ORDER BY SUM(p.points) DESC, MIN(p.created_at) ASC
      LIMIT :limit`,
    { kinds: WINNER_KINDS, days: WINNERS_DAYS, limit: WINNERS_LIMIT }
  );
  const items = rows.map((r, i) => ({
    rank: i + 1,
    userId: Number(r.user_id),
    name: shortName(r.firstname, r.lastname),
    avatarUrl: avatarUrlOf({ socialLinks: r.social_links }),
    points: Math.round(num(r.points) * 100) / 100,
    quizzes: num(r.quizzes),
  }));
  winnersCache = { at: Date.now(), items };
  return { ...base, items };
}

/** Tests: forget the cached winners. */
function resetWinnersCache() {
  winnersCache = { at: 0, items: null };
}

/** For signed-in routes: 403 while quiz classes aren't open to this person. */
async function assertCanSee(user) {
  if (!(await canSee(user))) throw new LiveQuizError(403, 'Quiz classes aren’t open yet. Check back soon.');
}

module.exports = { list, detail, show, winners, resetWinnersCache, shortName, canSee, assertCanSee };
