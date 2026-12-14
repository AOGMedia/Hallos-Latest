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

async function snapshot(row, { userId, role, member }) {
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
    const row = standing.people.find((p) => Number(p.userId) === Number(userId));
    return { userId: Number(userId), name: person.name, teamId: row?.teamId ?? null };
  };
  const [answerer, winner] = await Promise.all([named(latest?.answerer_id), named(latest?.winner_id)]);
  const [hands, myHand, myAttempt] = active
    ? await Promise.all([data.handsOf(active.id, { limit: 20 }), data.handOf(active.id, userId), data.attemptOf(active.id, userId)])
    : [{ queue: [], total: 0 }, null, null];
  const runs = rules.runsGame(role);
  // The host sees the next question in the lobby too, to get ready.
  const next = runs && ['open', 'live'].includes(row.status) ? await data.nextQuestion(row.id) : null;
  const me = standing.people.find((p) => Number(p.userId) === Number(userId));

  return {
    id: row.id,
    status: row.status,
    title: row.title,
    coverUrl: row.cover_url,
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
    ...(runs ? { runSheet: runSheet({ current: active ? question : null, next, played: progress.played, total: progress.total }) } : {}),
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
    currency: paid.summary?.currency ?? row.currency,
    winners,
    mine: paid.winners.find((w) => Number(w.userId) === Number(userId)) ?? null,
    ...(isHost ? { host: paid.host, summary: paid.summary } : {}),
  };
}

/** Results once the quiz has ended: the podium, everyone's standing and the teams. */
async function results(row, userId) {
  const [board, progress, prizes] = await Promise.all([leaderboard(row, userId), data.progress(row.id), prizesFor(row, userId)]);
  return {
    prizes,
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
