/**
 * When the AI player sends each answer. Pure: give it the times, it gives the
 * moment. The aim is a game that feels like two people playing side by side:
 * the AI answers the question the player is looking at, not racing ahead to
 * finish in thirty seconds.
 *
 * How the quiz app paces a person (pages/Gameplay.tsx):
 *   - the first question shows after the challenge intro (about INTRO_MS after the match starts)
 *   - each question runs QUESTION_MS; then the answer shows for REVEAL_MS before the next one
 *
 * How the server judges an answer (lobbyService.submitAnswer): each player's
 * clock for a question starts at their own previous answer (or the match
 * start), and an answer more than 12 s later is turned into a timeout. So the
 * AI never answers later than CLOCK_CAP_MS after its own previous answer: it
 * waits for the player, but only as long as a person could.
 */
const INTRO_MS = 5000;
const REVEAL_MS = 2000;
const QUESTION_MS = 10000;
const CLOCK_CAP_MS = 11000; // the server allows 12 s; this leaves room for a slow database
const MIN_REACTION_MS = 900;

/**
 * @param index            the question the AI answers next (0-based)
 * @param startedAt        when the match started (ms)
 * @param lastBotAnswerAt  when the AI's previous answer was recorded (ms), for index > 0
 * @param humanAnsweredAt  when the player answered each question (ms), by index; missing = not yet
 * @param step             this question's plan step ({ option, thinkMs })
 * @returns { dueAt, viewAt, waitingForPlayer }
 *          viewAt: when the AI "sees" the question. While waiting for the player it is the
 *          AI's own moment (its previous answer plus the reveal), for reporting the time.
 *          waitingForPlayer: the player hasn't reached this question yet; dueAt is then
 *          the latest moment the AI can wait, and it is recomputed once the player answers.
 */
function answerDueAt({ index, startedAt, lastBotAnswerAt, humanAnsweredAt = [], step }) {
  const ownClockStart = index === 0 ? startedAt : lastBotAnswerAt;
  const cap = ownClockStart + CLOCK_CAP_MS;
  const ownView = index === 0 ? startedAt + INTRO_MS : lastBotAnswerAt + REVEAL_MS;

  const humanPrevious = index === 0 ? null : humanAnsweredAt[index - 1];
  const humanView = index === 0 ? startedAt + INTRO_MS : (Number.isFinite(humanPrevious) ? humanPrevious + REVEAL_MS : null);

  // The player is still on an earlier question: the AI waits as long as a person could, then moves on.
  if (humanView === null) return { dueAt: cap, viewAt: ownView, waitingForPlayer: true };

  const viewAt = Math.max(ownView, humanView);
  const wanted = step.option === 'timeout' ? viewAt + QUESTION_MS : viewAt + (step.thinkMs || 0);
  const dueAt = Math.max(Math.min(wanted, cap), Math.min(ownView + MIN_REACTION_MS, cap));
  return { dueAt, viewAt: Math.min(viewAt, dueAt), waitingForPlayer: false };
}

/**
 * The seconds a person's app would have reported for this answer: the quiz app
 * sends whole seconds since the question appeared. The AI sends the same, so
 * the server scores both sides exactly alike.
 */
function reportedSeconds(answeredAt, viewAt) {
  if (!Number.isFinite(viewAt)) return 0;
  return Math.min(10, Math.max(0, Math.floor((answeredAt - viewAt) / 1000)));
}

/**
 * The player has answered every question and is looking at the results: the
 * AI sends its remaining answers quickly instead of making them wait a minute.
 *
 * Nothing about the outcome changes. The answers are the planned ones, and
 * each is sent with the clientTimestamp it would have carried at the AI's own
 * pace (the server scores the gap between that and the previous answer), so
 * the points come out exactly as if the AI had taken its time.
 */
const CATCH_UP_GAP_MS = 400;

function catchUpAnswer({ index, startedAt, lastBotAnswerAt, step }) {
  const clockStart = index === 0 ? startedAt : lastBotAnswerAt;
  const ownView = index === 0 ? startedAt + INTRO_MS : lastBotAnswerAt + REVEAL_MS;
  const think = step.option === 'timeout' ? QUESTION_MS : Math.max(step.thinkMs || 0, MIN_REACTION_MS);
  const naturalAt = Math.min(ownView + think, clockStart + CLOCK_CAP_MS);
  const clientTimestamp = naturalAt - reportedSeconds(naturalAt, ownView) * 1000;
  return { dueAt: (index === 0 ? startedAt : lastBotAnswerAt) + CATCH_UP_GAP_MS, clientTimestamp, seconds: think / 1000, catchingUp: true };
}

/**
 * Turn games: the player answers first, then the AI, one question at a time,
 * then both picks are shown together.
 *
 *   - the AI's turn starts the moment the player has answered, and lasts a few
 *     seconds while the player watches it choose
 *   - the next question shows TURN_REVEAL_MS after the AI's answer
 *
 * The AI waits for the player as long as it takes; the runtime ends the game
 * if they have really left.
 */
const TURN_INTRO_MS = 5000; // the challenge intro, with the app's hand-over into the game screen
const TURN_REVEAL_MS = 3500; // long enough to read the right answer and what each side picked
const TURN_THINK_MIN_MS = 1500;
// The AI's turn has its own short clock (the app counts it down), so the player
// is never left watching a long silence. A pick lands before the clock ends;
// running out of time is the clock reaching zero.
const TURN_CLOCK_MS = 5000;
const TURN_THINK_MAX_MS = 4600;

const turnThinkMs = (step) => (step.option === 'timeout'
  ? TURN_CLOCK_MS
  : Math.min(TURN_THINK_MAX_MS, Math.max(TURN_THINK_MIN_MS, 600 + (step.thinkMs || 0) * 0.55)));

function turnAnswer({ index, lastBotAnswerAt, humanAnsweredAt = [], step }) {
  const answeredAt = humanAnsweredAt[index];
  if (!Number.isFinite(answeredAt)) return { waitingForPlayer: true };
  const viewAt = Math.max(answeredAt, lastBotAnswerAt || 0);
  return { dueAt: viewAt + turnThinkMs(step), viewAt, waitingForPlayer: false };
}

/**
 * When a turn started, for scoring. `latest` is the newest answer by either
 * side. If it is for this question, the other side just played and the turn
 * started there; otherwise this is a new question, shown after the reveal.
 */
function turnStartedAt({ startedAt, latest, questionId }) {
  if (!latest) return startedAt + TURN_INTRO_MS;
  const at = Number(latest.serverTimestamp);
  return latest.questionId === questionId ? at : at + TURN_REVEAL_MS;
}

module.exports = {
  turnAnswer, turnStartedAt, TURN_INTRO_MS, TURN_REVEAL_MS, TURN_THINK_MIN_MS, TURN_THINK_MAX_MS, TURN_CLOCK_MS,
  answerDueAt, catchUpAnswer, reportedSeconds,
  INTRO_MS, REVEAL_MS, QUESTION_MS, CLOCK_CAP_MS, MIN_REACTION_MS, CATCH_UP_GAP_MS,
};
