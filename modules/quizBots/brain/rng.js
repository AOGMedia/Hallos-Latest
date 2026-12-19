/**
 * A small seeded random number generator, so an AI game is repeatable: the same
 * seed (the match id) always gives the same plan. That makes a game replayable
 * after a restart and every behaviour rule testable.
 */

/** A 32-bit hash of a string (xmur3). */
function hashSeed(text) {
  let h = 1779033703 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}

/** A generator of numbers in [0, 1) from a seed string (mulberry32). */
function createRng(seed) {
  let a = hashSeed(String(seed));
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** A standard normal number (Box-Muller). */
  const normal = () => {
    const u = Math.max(next(), 1e-12);
    const v = next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  /** One item of a non-empty array. */
  const pick = (items) => items[Math.floor(next() * items.length)];
  return { next, normal, pick };
}

module.exports = { createRng, hashSeed };
