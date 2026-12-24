/**
 * The one error type this module throws on purpose. `status` is the HTTP status,
 * `message` is shown to players as is (plain words, no technical terms), and
 * `code` lets the quiz app pick the right screen and button for it.
 */
class QuizBotError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'QuizBotError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Everything a player can be told, in one place so the wording stays consistent. */
const errors = {
  off: () => new QuizBotError(503, 'AI_OFF', 'AI players are taking a break. Challenge a real player or check back soon.'),
  busy: () => new QuizBotError(503, 'AI_BUSY', 'All AI players are in games right now. Try again in a minute.', { retryAfterSeconds: 60 }),
  hourlyLimit: (retryAfterSeconds) => {
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return new QuizBotError(
      429,
      'HOURLY_LIMIT',
      `Great practice session! Take a short break and play again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      { retryAfterSeconds }
    );
  },
  tooFast: () => new QuizBotError(429, 'TOO_FAST', 'Slow down a little and try again in a moment.', { retryAfterSeconds: 10 }),
  inMatch: (matchId) => new QuizBotError(409, 'IN_MATCH', 'You’re already in a game. Finish it first.', { matchId }),
  unknownOpponent: () => new QuizBotError(404, 'UNKNOWN_OPPONENT', 'That AI player isn’t available. Pick another one.'),
  badCategory: () => new QuizBotError(400, 'BAD_CATEGORY', 'Pick a category to play.'),
  thinCategory: () => new QuizBotError(422, 'THIN_CATEGORY', 'This category doesn’t have enough questions yet. Pick another one.'),
  matchNotFound: () => new QuizBotError(404, 'MATCH_NOT_FOUND', 'We couldn’t find that game.'),
  stillPlaying: () => new QuizBotError(409, 'STILL_PLAYING', 'The game is still going. Results show when it ends.'),
  // Ways to play (modes.js)
  badMode: () => new QuizBotError(400, 'BAD_MODE', 'That way to play isn’t available. Pick another one.'),
  modeLocked: (level) => new QuizBotError(403, 'MODE_LOCKED', `This opens at level ${level} on the season road. Keep playing to get there.`, { level }),
  noBossTries: (retryAfterSeconds) => new QuizBotError(429, 'BOSS_TRIES', 'That’s all 3 tries at the boss today. Come back tomorrow.', { retryAfterSeconds }),
  bossBeaten: () => new QuizBotError(409, 'BOSS_BEATEN', 'You beat this week’s boss already. A new boss comes on Monday.'),
};

module.exports = { QuizBotError, errors };
