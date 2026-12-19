const { setting } = require('../settings');
const rules = require('../rules/game');
const data = require('./data');
const { publicRound, runSheet, boardSummary, iso } = require('./payloads');

/**
 * Everything a client needs to draw the room from scratch: on join, after a
 * reconnect, or when it notices a missed event. The answer of an open round is
 * never in it, except in the host's run sheet.
 */

async function ranked(episodeId, showId) {
  const [people, teams] = await Promise.all([data.standings(episodeId), data.teamsOf(showId)]);
  const rankedPeople = rules.rankPeople(people);
  return { people: rankedPeople, teams: rules.rankTeams(rankedPeople, teams), rawTeams: teams };
}

/** The small leaderboard the room events carry. */
async function board(episodeId) {
  const [{ show_id: showId }] = await require('../services/store').select('SELECT show_id FROM live_quiz_episodes WHERE id = :episodeId', { episodeId });
  const { people, teams } = await ranked(episodeId, showId);
  return boardSummary(people, teams);
}

const personRow = (p) =>
  p && { rank: p.rank, userId: p.userId, name: p.name, avatarUrl: p.avatarUrl, teamId: p.teamId, answered: p.answered, correct: p.correct, points: p.points };

/** The full leaderboard: every contestant and every team, plus the caller's own row. */
async function leaderboard(row, userId) {
  const { people, teams } = await ranked(row.id, row.show_id);
  return {
    people: people.map(personRow),
    teams: teams.map((t) => ({ id: t.id, name: t.name, badge: t.badge, colour: t.colour, points: t.points, correct: t.correct, answered: t.answered, members: t.members, rank: t.rank })),
    me: personRow(people.find((p) => Number(p.userId) === Number(userId))) ?? null,
  };
}

/** The parts of the room that are the same for everyone in it. */
async function sharedParts(row) {
  const [host, progress, latest, cohosts, standing] = await Promise.all([
    data.person(row.host_id),
    data.progress(row.id),
    data.latestRound(row.id),
    data.cohostsOf(row.id),
    ranked(row.id, row.show_id),
  ]);
  const question = latest ? await data.questionById(latest.question_id) : null;
  const active = rules.isActive(latest) ? latest : null;
  // Names for "Jane is answering" and "Jane got it!" after a reload.
  const named = async (userId) => {
    if (!userId) return null;
    const person = await data.person(userId);
    const found = standing.people.find((p) => Number(p.userId) === Number(userId));
    return { userId: Number(userId), name: person.name, teamId: found?.teamId ?? null };
  };
  const [answerer, winner, hands] = await Promise.all([
    named(latest?.answerer_id),
    named(latest?.winner_id),
    active ? data.handsOf(active.id, { limit: 20 }) : { queue: [], total: 0 },
  ]);
  return { host, progress, latest, cohosts, standing, question, active, answerer, winner, hands };
}

/**
 * When video can't connect, every phone in the room reads it every few
 * seconds. Those reads (contestants and viewers only, never the host) share
 * the common part for up to a second, so 300 phones polling cost about one
 * read a second instead of 100. A change to the quiz's status, pause or event
 * number starts afresh at once; personal parts (your hand, your answer, your
 * place) are always read live.
 */
const SHARED_MS = 1000;
const sharedCache = new Map(); // episodeId -> { key, at, parts }

function cachedSharedParts(row) {
  const key = `${row.status}|${row.event_seq}|${row.paused_at ? new Date(row.paused_at).getTime() : ''}`;
  const hit = sharedCache.get(row.id);
  if (hit && hit.key === key && Date.now() - hit.at < SHARED_MS) return hit.parts;
  const parts = sharedParts(row);
  sharedCache.set(row.id, { key, at: Date.now(), parts });
  // A failed read isn't kept for anyone else.
  parts.catch(() => {
    if (sharedCache.get(row.id)?.parts === parts) sharedCache.delete(row.id);
  });
  // Old quizzes drop out as the map grows.
  if (sharedCache.size > 500) {
    for (const [id, entry] of sharedCache) if (Date.now() - entry.at > SHARED_MS) sharedCache.delete(id);
  }
  return parts;
}

/**
 * The room for one person. `shared: true` (contestants and viewers polling)
 * may reuse the common part from up to a second ago; see cachedSharedParts.
 */
async function snapshot(row, { userId, role, member, shared = false }) {
  const runs = rules.runsGame(role);
  const { host, progress, latest, cohosts, standing, question, active, answerer, winner, hands } = await (shared && !runs
    ? cachedSharedParts(row)
    : sharedParts(row));
  const [myHand, myAttempt] = active ? await Promise.all([data.handOf(active.id, userId), data.attemptOf(active.id, userId)]) : [null, null];
  // The host sees the next question in the lobby too, to get ready.
  const next = runs && ['open', 'live'].includes(row.status) ? await data.nextQuestion(row.id) : null;
  const me = standing.people.find((p) => Number(p.userId) === Number(userId));
  // Hosts see how many contestants have come in: Push waits for at least one.
  const playersJoined = runs && ['open', 'live'].includes(row.status) ? await data.playersJoined(row.id) : undefined;
  const { posterOf } = require('../services/store');

  return {
    id: row.id,
    status: row.status,
    title: row.title,
    coverUrl: row.cover_url,
    poster: posterOf(row),
    recording: require('./recording').stateOf(row),
    kind: row.kind,
    startsAt: iso(row.starts_at),
    liveAt: iso(row.live_at),
    endedAt: iso(row.ended_at),
    endReason: row.end_reason ?? null,
    sponsor: row.sponsor_name ? { name: row.sponsor_name, logoUrl: row.sponsor_logo_url, url: row.sponsor_url } : null,
    host: { id: host.id, name: host.name, avatarUrl: host.avatarUrl },
    cohosts: cohosts.map((c) => ({ userId: c.user_id, name: data.nameOf(c) })),
    answerSeconds: row.answer_seconds,
    turnMode: Boolean(row.turn_mode),
    paused: row.paused_at ? { since: iso(row.paused_at), reason: row.pause_reason } : null,
    progress: { played: progress.played, total: progress.total, pushed: progress.pushed },
    round: latest ? { ...publicRound(latest, question), answerer, winner } : null,
    hands,
    contestants: standing.people.length,
    teams: standing.rawTeams.map((t) => ({ id: t.id, name: t.name, badge: t.badge, colour: t.colour })),
    leaderboard: { ...boardSummary(standing.people, standing.teams, 10), me: personRow(me) ?? null },
    chat: { slowModeSeconds: row.slow_mode_seconds ?? 0, muted: Boolean(member?.chat_muted), mutedUserIds: runs ? await data.mutedOf(row.id) : undefined },
    pointsName: setting('currency_name'),
    pointsShort: setting('currency_short'),
    me: {
      userId,
      role,
      hand: myHand?.state ?? null,
      attempted: Boolean(myAttempt),
      teamId: me?.teamId ?? null,
    },
    ...(runs ? { runSheet: runSheet({ current: active ? question : null, next, played: progress.played, total: progress.total }), playersJoined } : {}),
    seq: Number(row.event_seq ?? 0),
    serverTime: new Date().toISOString(),
  };
}

/**
 * What the quiz paid: 'none' (it had no rewards), 'pending' (paying out now)
 * or 'paid', with each winner's total. `mine` is the caller's; the host also
 * gets `host` (unused rewards back and their share of the entry fees).
 */
async function prizesFor(row, userId) {
  const store = require('../services/store');
  const [[{ count }], paid] = await Promise.all([
    store.select('SELECT COUNT(*)::int AS count FROM live_quiz_rewards WHERE episode_id = :id', { id: row.id }),
    require('../services/payouts').resultsOf(row.id),
  ]);
  const isHost = Number(row.host_id) === Number(userId);
  // Nothing to pay this person about: no rewards, and (for the host) no entry fees either.
  const involvesMoney = count > 0 || (isHost && Number(row.price_points) > 0);
  if (!involvesMoney) return { status: 'none', winners: [], mine: null };
  const winners = paid.winners.map(({ userId: id, amount, points, currency }) => ({ userId: id, amount, points, currency }));
  return {
    status: paid.status,
    // The payout failed and the sweeper is retrying it: the results say "delayed", not "working it out".
    delayed: paid.delayed === true,
    currency: paid.summary?.currency ?? row.currency,
    winners,
    mine: paid.winners.find((w) => Number(w.userId) === Number(userId)) ?? null,
    ...(isHost ? { host: paid.host, summary: paid.summary } : {}),
  };
}

/** Results once the quiz has ended: the podium, everyone's standing and the teams. */
/**
 * The gifts the host sent this person, in points: what was sent and what they
 * received (their share). Null when there are none, or if it can't be read
 * (results never fail over it).
 */
async function giftsFromHost(episodeId, userId) {
  try {
    const [r] = await require('../services/store').select(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(points), 0) AS points,
              COALESCE(SUM(host_share_minor::numeric / NULLIF(minor_per_point, 0)), 0) AS received
         FROM live_quiz_gifts WHERE episode_id = :episodeId AND recipient_id = :userId`,
      { episodeId, userId }
    );
    if (!r || !r.count) return null;
    return { count: r.count, points: Number(r.points), received: Math.floor(Number(r.received) * 100) / 100 };
  } catch {
    return null;
  }
}

async function results(row, userId) {
  const [board, progress, prizes, fromHost] = await Promise.all([
    leaderboard(row, userId),
    data.progress(row.id),
    prizesFor(row, userId),
    giftsFromHost(row.id, userId),
  ]);
  return {
    prizes,
    giftsFromHost: fromHost,
    id: row.id,
    title: row.title,
    status: row.status,
    endedAt: iso(row.ended_at),
    endReason: row.end_reason ?? null,
    played: progress.played,
    total: progress.total,
    podium: board.people.slice(0, 3),
    ...board,
    pointsName: setting('currency_name'),
    pointsShort: setting('currency_short'),
  };
}

module.exports = { snapshot, board, leaderboard, results };
