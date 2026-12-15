/**
 * The quiz room's rules, as plain functions (no database, no clock of their own),
 * so every state change can be unit tested. The services read rows, ask these
 * rules, then write.
 *
 * A round is one pushed question:
 *   open       the question is up, hands can go up, the main countdown runs
 *   answering  the host picked a hand; the main countdown is frozen
 *              (remaining_ms) and the picked contestant has answer_deadline_at
 *   won        someone answered correctly            (closed)
 *   timed_out  the main countdown ran out            (closed)
 *   skipped    the host skipped it, or the quiz ended (closed)
 */

const ACTIVE = ['open', 'answering'];
const CLOSED = ['won', 'timed_out', 'skipped'];
const ROLES = ['host', 'cohost', 'contestant', 'viewer'];

/** How long the picked contestant's answer can be late (network) and still count. */
const ANSWER_GRACE_MS = 1500;
/** Host (or a co-host) counts as running the quiz if their room pinged within this. */
const PRESENCE_MS = 30_000;

const isActive = (round) => Boolean(round && ACTIVE.includes(round.status));

/** Who this person is in the room. A co-host never plays, even if registered. */
function roleOf({ userId, hostId, cohost = false, registrationStatus = null }) {
  if (userId != null && Number(userId) === Number(hostId)) return 'host';
  if (cohost) return 'cohost';
  if (registrationStatus === 'confirmed') return 'contestant';
  return 'viewer';
}

const runsGame = (role) => role === 'host' || role === 'cohost';

/** Points a correct answer earns: the quiz's points for the question's difficulty. No negatives. */
function pointsFor(difficulty, episode) {
  const value = Number(episode[`points_${difficulty}`] ?? episode.points?.[difficulty] ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** In turn mode, the team whose turn round `number` (1-based) is; null otherwise. */
function turnTeamFor(number, teams, turnMode) {
  if (!turnMode || !teams?.length) return null;
  return teams[(number - 1) % teams.length].id;
}

const remainingMs = (deadline, now) => (deadline ? Math.max(0, new Date(deadline).getTime() - now.getTime()) : 0);

/** Why the host can't go live now, or null. */
function goLiveBlock({ status, startsAt, now, earlyMinutes, noShowMinutes }) {
  if (status === 'live') return null; // going live again is a no-op
  if (status !== 'open') return 'This quiz isn’t ready to go live.';
  const start = new Date(startsAt).getTime();
  if (now.getTime() < start - earlyMinutes * 60_000) {
    return `You can go live from ${earlyMinutes} minutes before the start.`;
  }
  if (now.getTime() > start + noShowMinutes * 60_000) return 'It’s too late to go live. This quiz will be cancelled and refunded.';
  return null;
}

/**
 * Why a quiz can't go live because enough others already are, or null.
 * `max` 0 means no limit (the default).
 */
function liveAtOnceBlock({ liveNow, max }) {
  if (!(Number(max) > 0)) return null;
  if (Number(liveNow) < Number(max)) return null;
  return 'Too many quizzes are live right now. Please try again in a minute or two.';
}

/** Why the host can't push a question now, or null. */
function pushBlock({ status, paused, activeRound, nextQuestion, playersJoined }) {
  if (status !== 'live') return 'The quiz isn’t live.';
  if (paused) return 'Resume the quiz first.';
  if (activeRound) return 'Finish or skip the current question first.';
  if (!nextQuestion) return 'Every question has been played. End the quiz to show the results.';
  // Left out (older callers): no check. Zero: nobody has come in to play yet.
  if (playersJoined === 0) return 'Nobody has joined to play yet. Wait for a contestant to come into the room.';
  return null;
}

/** Why the host can't pick `hand` now, or null. */
function pickBlock({ status, paused, round, hand, turnTeamId }) {
  if (status !== 'live') return 'The quiz isn’t live.';
  if (paused) return 'Resume the quiz first.';
  if (!round || round.status !== 'open') {
    return round?.status === 'answering' ? 'Someone is answering. Wait for their answer.' : 'There’s no open question.';
  }
  if (!hand || hand.state !== 'up') return 'That hand isn’t up any more.';
  if (turnTeamId && !round.open_to_all && hand.team_id !== turnTeamId) {
    return 'It’s another team’s turn. Pick from their hands, or open the question to everyone.';
  }
  return null;
}

/** Why this contestant can't raise (or lower) a hand now, or null. */
function handBlock({ role, round, paused, attempted }) {
  if (role !== 'contestant') return 'Only contestants can raise a hand.';
  if (!isActive(round)) return 'There’s no open question.';
  if (paused) return 'The quiz is paused.';
  if (attempted) return 'You’ve had your turn on this question.';
  return null;
}

/**
 * Why this answer doesn't count, or null. Answers are only taken from the
 * picked contestant, while their answer timer runs (plus a little grace).
 */
function answerBlock({ role, round, userId, paused, now }) {
  if (role !== 'contestant') return 'Only contestants can answer.';
  if (!round || round.status !== 'answering' || Number(round.answerer_id) !== Number(userId)) return 'It’s not your turn to answer.';
  if (paused) return 'The quiz is paused.';
  if (now.getTime() > new Date(round.answer_deadline_at).getTime() + ANSWER_GRACE_MS) return 'Time ran out for your answer.';
  return null;
}

/** A clean answer body: { roundId, option } or a message. */
function cleanAnswer(body) {
  const option = Number(body?.option);
  if (!Number.isInteger(option) || option < 0 || option > 4) return { error: 'Choose one of the options.' };
  const roundId = typeof body?.roundId === 'string' ? body.roundId : null;
  if (!roundId) return { error: 'This question has closed.' };
  return { roundId, option };
}

/**
 * Standings order: points, then correct answers, then less total answer time,
 * then earlier registration (then user id, so the order is always the same).
 */
function compareStanding(a, b) {
  return (
    b.points - a.points ||
    b.correct - a.correct ||
    a.answerMs - b.answerMs ||
    new Date(a.registeredAt).getTime() - new Date(b.registeredAt).getTime() ||
    Number(a.userId) - Number(b.userId)
  );
}

/** People sorted and numbered 1, 2, 3… (the tie-breaks make every rank unique). */
function rankPeople(people) {
  return [...people].sort(compareStanding).map((p, i) => ({ ...p, rank: i + 1 }));
}

/** Team totals, sorted by points then correct answers. Teams with nobody still show. */
function rankTeams(people, teams) {
  const totals = new Map(teams.map((t) => [t.id, { ...t, points: 0, correct: 0, answered: 0, members: 0 }]));
  for (const p of people) {
    const team = totals.get(p.teamId);
    if (!team) continue;
    team.points += p.points;
    team.correct += p.correct;
    team.answered += p.answered;
    team.members += 1;
  }
  return [...totals.values()]
    .sort((a, b) => b.points - a.points || b.correct - a.correct || (a.position ?? 0) - (b.position ?? 0))
    .map((t, i) => ({ ...t, rank: i + 1 }));
}

/** Whether enough of the quiz was played to pay by the standings (at least half). */
const enoughPlayed = (played, total) => total > 0 && played * 2 >= total;

/**
 * What a quiz with nobody running it should do once the grace time has passed:
 * 'end' (pay by current standings) or 'cancel' (refund everyone).
 */
const abandonOutcome = (played, total) => (enoughPlayed(played, total) ? 'end' : 'cancel');

/** Who can end the quiz: the host always; a co-host only once the last question has been played. */
function endBlock({ role, played, total }) {
  if (role === 'host') return null;
  if (role === 'cohost') return played >= total ? null : 'Only the host can end the quiz before the last question.';
  return 'Only the host can end the quiz.';
}

/** Moderation input, cleaned: { action, userId?, seconds? } or { error }. */
const MODERATION = ['mute_chat', 'unmute_chat', 'remove', 'slow_mode', 'mute_all'];
function cleanModeration(body) {
  const action = body?.action;
  if (!MODERATION.includes(action)) return { error: 'Choose what to do.' };
  if (action === 'slow_mode') {
    const seconds = Number(body.seconds ?? 0);
    if (![0, 5, 10, 30, 60].includes(seconds)) return { error: 'Slow mode can be off, 5, 10, 30 or 60 seconds.' };
    return { action, seconds };
  }
  if (action === 'mute_all') return { action };
  const userId = Number(body.userId);
  if (!Number.isInteger(userId) || userId <= 0) return { error: 'Choose a person.' };
  return { action, userId };
}

module.exports = {
  liveAtOnceBlock,
  ACTIVE,
  CLOSED,
  ROLES,
  ANSWER_GRACE_MS,
  PRESENCE_MS,
  MODERATION,
  isActive,
  roleOf,
  runsGame,
  pointsFor,
  turnTeamFor,
  remainingMs,
  goLiveBlock,
  pushBlock,
  pickBlock,
  handBlock,
  answerBlock,
  cleanAnswer,
  compareStanding,
  rankPeople,
  rankTeams,
  enoughPlayed,
  abandonOutcome,
  endBlock,
  cleanModeration,
};
