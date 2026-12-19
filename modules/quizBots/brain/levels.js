/**
 * How each level plays, by question difficulty. Tuned to feel like real people
 * of that standard, never to steer who wins: there is no "keep it close" or
 * "let them win" rule anywhere. Every level can be beaten by a better or faster
 * player, and every level can beat a weaker one.
 *
 *   know      chance they actually know the answer
 *   timeout   when they don't know: chance they run out of time instead of guessing
 *   thinkMs   typical (median) thinking time when they know it; unsure answers take longer
 */
const LEVELS = Object.freeze({
  rookie: Object.freeze({
    know: { easy: 0.4, medium: 0.22, hard: 0.1 },
    timeout: { easy: 0.08, medium: 0.14, hard: 0.22 },
    thinkMs: { easy: 4400, medium: 5600, hard: 6600 },
  }),
  pro: Object.freeze({
    know: { easy: 0.62, medium: 0.42, hard: 0.25 },
    timeout: { easy: 0.04, medium: 0.08, hard: 0.14 },
    thinkMs: { easy: 3600, medium: 4700, hard: 5800 },
  }),
  genius: Object.freeze({
    know: { easy: 0.78, medium: 0.6, hard: 0.42 },
    timeout: { easy: 0.03, medium: 0.06, hard: 0.11 },
    thinkMs: { easy: 3100, medium: 4100, hard: 5100 },
  }),
});

/** Knowing a category well (or badly) moves the chance of knowing an answer by this much. */
const STRONG_BONUS = 0.12;
const WEAK_PENALTY = 0.18;

/** A streak of right (or wrong) answers nudges confidence and speed, a little. */
const MOMENTUM_STEP = 0.03; // per streak step, on the chance of knowing
const MOMENTUM_SPEED = 0.05; // per streak step, on thinking time
const MOMENTUM_MAX = 2;

/** Unsure answers take this much longer than sure ones; impulsive guesses this much less. */
const UNSURE_SLOWDOWN = 1.35;
const IMPULSIVE_SPEEDUP = 0.55;

/** How spread out thinking times are (log-normal sigma). */
const THINK_SPREAD = 0.32;

/** Never quicker than a person can read and tap, never past the question's time. */
const THINK_MIN_MS = 1300;
const THINK_MAX_MS = 9200;

module.exports = {
  LEVELS,
  STRONG_BONUS,
  WEAK_PENALTY,
  MOMENTUM_STEP,
  MOMENTUM_SPEED,
  MOMENTUM_MAX,
  UNSURE_SLOWDOWN,
  IMPULSIVE_SPEEDUP,
  THINK_SPREAD,
  THINK_MIN_MS,
  THINK_MAX_MS,
};
