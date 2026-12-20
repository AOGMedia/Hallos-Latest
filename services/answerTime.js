/**
 * How long a player took to answer, for showing to both players and for
 * settling a tie. Pure: no database, no clock of its own.
 *
 * The server measures it, from the moment the question reached the player to
 * the moment the answer arrived, so an app can't claim to be faster than it was:
 *   - `measured` is the server's own figure
 *   - `claimed` is what the app says. It only counts when it is SLOWER (answers
 *     saved up while offline arrive together and would otherwise look instant)
 *   - `slack` is how far the server's figure may be off. Only the first question
 *     has any: how long the game took to open differs from phone to phone
 */
const MAX_SECONDS = 10;
const REVEAL_SECONDS = 2; // a person-vs-person game shows the answer this long before the next question
const INTRO_SECONDS = 5; // from the match starting to the first question showing
const FIRST_QUESTION_SLACK = 3;

const clamp = (n) => Math.min(MAX_SECONDS, Math.max(0, Number.isFinite(n) ? n : 0));
const toMs = (n) => Math.round(n * 1000) / 1000;

function answerSeconds({ timedOut = false, claimed = 0, measured = 0, slack = 0 }) {
  if (timedOut) return MAX_SECONDS;
  return toMs(Math.max(clamp(claimed), clamp(measured - slack)));
}

/** A player's total, or null when any answer has no time (a game from before times were kept). */
function totalSeconds(participant) {
  const times = participant?.answerTimes;
  const answers = participant?.answers;
  if (!Array.isArray(times) || !Array.isArray(answers) || !answers.length || times.length !== answers.length) return null;
  return toMs(times.reduce((sum, t) => sum + Number(t), 0));
}

module.exports = { answerSeconds, totalSeconds, MAX_SECONDS, REVEAL_SECONDS, INTRO_SECONDS, FIRST_QUESTION_SLACK };
