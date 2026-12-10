const { CLOSED } = require('../rules/game');

/**
 * The shapes the room sees. The correct option is only ever added for a closed
 * round: this file is the one place that decides it, and the tests check it.
 */

const iso = (d) => (d ? new Date(d).toISOString() : null);

/** A round as everyone in the room sees it. */
function publicRound(round, question) {
  if (!round || !question) return null;
  const closed = CLOSED.includes(round.status);
  return {
    id: round.id,
    number: round.number,
    status: round.status,
    text: question.text,
    options: question.options,
    difficulty: question.difficulty,
    points: round.points,
    seconds: round.seconds,
    openedAt: iso(round.opened_at),
    deadlineAt: iso(round.deadline_at),
    remainingMs: round.remaining_ms ?? null,
    answererId: round.answerer_id ?? null,
    answerDeadlineAt: iso(round.answer_deadline_at),
    winnerId: round.winner_id ?? null,
    turnTeamId: round.turn_team_id ?? null,
    openToAll: Boolean(round.open_to_all),
    ...(closed ? { correctIndex: question.correct_index } : {}),
  };
}

/** The host's run sheet: the current question with its answer, and the next one. */
function runSheet({ current, next, played, total }) {
  const q = (question) =>
    question
      ? { id: question.id, position: question.position, text: question.text, options: question.options, correctIndex: question.correct_index, difficulty: question.difficulty, seconds: question.seconds }
      : null;
  return { current: q(current), next: q(next), played, total };
}

/** The small leaderboard sent with events: the top people and every team. */
function boardSummary(people, teams, top = 5) {
  return {
    people: people.slice(0, top).map((p) => ({ rank: p.rank, userId: p.userId, name: p.name, teamId: p.teamId, points: p.points, correct: p.correct, answered: p.answered })),
    teams: teams.map((t) => ({ id: t.id, name: t.name, badge: t.badge, colour: t.colour, points: t.points, correct: t.correct, rank: t.rank })),
  };
}

module.exports = { publicRound, runSheet, boardSummary, iso };
