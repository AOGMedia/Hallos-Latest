const { createRng } = require('./rng');
const L = require('./levels');

/**
 * Decides, at the start of a game, how an AI player will answer each question:
 * which option, after how long, and whether it actually knew it. Pure: no
 * database, no clock. The same inputs and seed always give the same plan.
 *
 * The plan is a person's game, not a scripted outcome. For each question:
 *   1. Do they know it? Their level and the question's difficulty, nudged by
 *      their strong and weak categories, their current streak, and (when the
 *      AI was asked) how sure it was.
 *   2. Knew it: they answer with what they know, fairly quickly. When an AI
 *      provider answered, "what they know" is that answer, which can itself be
 *      wrong, just like a person who is sure and mistaken.
 *   3. Didn't know: they either run out of time or guess between the options,
 *      slowly when unsure or in a quick blurt if they're the impulsive type.
 *      A guess can land on the right answer, as it does for people.
 */

const normalizeName = (name) => String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const difficultyOf = (d) => (['easy', 'medium', 'hard'].includes(String(d).toLowerCase()) ? String(d).toLowerCase() : 'medium');

/** The option letters of a question, e.g. ['a', 'b', 'c', 'd']. */
const optionKeys = (options) => Object.keys(options || {}).map((k) => k.toLowerCase()).filter((k) => /^[a-e]$/.test(k)).sort();

/** How the category affects this player: 'strong', 'weak' or null. */
function categoryAffinity(persona, categoryName) {
  const name = normalizeName(categoryName);
  if (!name) return null;
  if (persona.strong.some((c) => normalizeName(c) === name)) return 'strong';
  if (persona.weak.some((c) => normalizeName(c) === name)) return 'weak';
  return null;
}

/** The chance this player knows the answer to one question. */
function knowChance({ persona, difficulty, affinity, confidence = null, momentum = 0 }) {
  const level = L.LEVELS[persona.level] || L.LEVELS.pro;
  let chance = level.know[difficultyOf(difficulty)];
  if (affinity === 'strong') chance += L.STRONG_BONUS;
  if (affinity === 'weak') chance -= L.WEAK_PENALTY;
  // An AI that was unsure makes for a player who is unsure too.
  if (typeof confidence === 'number' && Number.isFinite(confidence)) chance *= 0.6 + 0.4 * clamp(confidence, 0, 1);
  chance += clamp(momentum, -L.MOMENTUM_MAX, L.MOMENTUM_MAX) * L.MOMENTUM_STEP;
  return clamp(chance, 0.03, 0.97);
}

/** A natural thinking time in ms. `mode`: 'sure', 'unsure' or 'impulsive'. */
function thinkTime(rng, { persona, difficulty, mode, momentum = 0 }) {
  const level = L.LEVELS[persona.level] || L.LEVELS.pro;
  const modeFactor = mode === 'unsure' ? L.UNSURE_SLOWDOWN : mode === 'impulsive' ? L.IMPULSIVE_SPEEDUP : 1;
  const streakFactor = 1 - clamp(momentum, -L.MOMENTUM_MAX, L.MOMENTUM_MAX) * L.MOMENTUM_SPEED;
  const median = level.thinkMs[difficultyOf(difficulty)] * (persona.speed || 1) * modeFactor * streakFactor;
  return Math.round(clamp(median * Math.exp(L.THINK_SPREAD * rng.normal()), L.THINK_MIN_MS, L.THINK_MAX_MS));
}

/**
 * The whole game's plan.
 *
 * @param persona      from personas/roster.js
 * @param categoryName the match's category name
 * @param questions    [{ id, difficulty, correctAnswer, options }] in match order
 * @param knowledge    Map questionId → { answer, confidence } from an AI provider (may be empty)
 * @param seed         usually the match id
 * @returns { version, seed, steps: [{ questionId, option, thinkMs, knew, correct, source }] }
 *          option is a letter or 'timeout'; thinkMs is null for a timeout.
 */
function buildPlan({ persona, categoryName, questions, knowledge = new Map(), seed }) {
  const rng = createRng(`${seed}:${persona.key}`);
  const affinity = categoryAffinity(persona, categoryName);
  const level = L.LEVELS[persona.level] || L.LEVELS.pro;
  let momentum = 0;

  const steps = questions.map((q) => {
    const difficulty = difficultyOf(q.difficulty);
    const keys = optionKeys(q.options);
    const correctAnswer = String(q.correctAnswer || '').toLowerCase();
    const known = knowledge.get(q.id);
    const aiAnswer = known && keys.includes(String(known.answer).toLowerCase()) ? String(known.answer).toLowerCase() : null;
    const confidence = aiAnswer ? known.confidence : null;

    const knew = rng.next() < knowChance({ persona, difficulty, affinity, confidence, momentum });
    let option;
    let thinkMs;
    let source = 'builtin';

    if (knew) {
      option = aiAnswer || correctAnswer;
      if (aiAnswer) source = 'ai';
      thinkMs = thinkTime(rng, { persona, difficulty, mode: 'sure', momentum });
    } else if (rng.next() < level.timeout[difficulty]) {
      option = 'timeout';
      thinkMs = null;
    } else {
      const impulsive = rng.next() < (persona.impulsive || 0);
      option = keys.length ? rng.pick(keys) : correctAnswer;
      thinkMs = thinkTime(rng, { persona, difficulty, mode: impulsive ? 'impulsive' : 'unsure', momentum });
    }

    const correct = option === correctAnswer;
    momentum = clamp(momentum + (correct ? 1 : -1), -L.MOMENTUM_MAX, L.MOMENTUM_MAX);
    return { questionId: q.id, option, thinkMs, knew, correct, source };
  });

  return { version: 1, seed: String(seed), persona: persona.key, steps };
}

module.exports = { buildPlan, knowChance, thinkTime, categoryAffinity, optionKeys, normalizeName };
