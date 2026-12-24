'use strict';
/**
 * Stage 4b of the climb, as plain rules over one player's row: which ways to
 * play are open, the Survival ladder, the Boss of the week, and the quick
 * reaction words. No database and no clock of its own, like model.js.
 *
 * Extra row field: play { ladder: { step, best, runs }, boss: { day, tries, won } }.
 *   ladder.step  the next step (0 = Rookie Zara ... 5 = Genius Sage)
 *   boss.won     the week whose boss they beat
 *
 * Nothing here is money, and nothing changes questions or scores (the game
 * rules of each way to play live in modules/quizBots/modes.js).
 */
const model = require('./model');
const collection = require('./collection');

/** The road level that opens each way to play (it matches the stop on the season road). */
const levelFor = (name) => (collection.ROAD.findIndex((s) => s.kind === 'mode' && s.name === name) + 1) || 1;
const MODES = [
  { id: 'roulette', name: 'Category roulette', line: 'A surprise category every question' },
  { id: 'ladder', name: 'Survival ladder', line: 'How many AI players in a row?' },
  { id: 'speed', name: 'Speed round', line: '5 seconds a question' },
  { id: 'sudden', name: 'Sudden death', line: 'One wrong answer ends it' },
].map((m) => ({ ...m, at: levelFor(m.name) }));
/** The rules as the game plays them (quizBots/modes.js), for the lobby's sheets. */
const rulesOf = (id) => {
  try { return [...(require('../quizBots/modes').MODES[id]?.rules || [])]; } catch { return []; }
};

/** The ladder, easiest first: two of each level. */
const LADDER = ['zara', 'kemi', 'tunde', 'leo', 'chidi', 'sage'];
/** Who is boss, week by week (counted from a Monday). */
const BOSSES = ['chidi', 'sage', 'tunde', 'zara', 'leo', 'kemi'];
const BOSS_EPOCH = Date.parse('2026-12-21T00:00:00Z'); // a Monday: Chidi's week
const BOSS_TRIES = 3;

/** Quick reaction words: fixed, nothing typed. Each pair opens on the road. */
const WORDS = [
  { words: ['GG'], at: 1 },
  { words: ['Good one', 'Wow'], at: (collection.ROAD.findIndex((s) => s.kind === 'reaction') + 1) || 3 },
  { words: ['Too easy', 'Rematch?'], at: (collection.ROAD.findIndex((s, i) => s.kind === 'reaction' && i > 3) + 1) || 11 },
];
const ALL_WORDS = WORDS.flatMap((w) => w.words);
const wordsFor = (level) => WORDS.filter((w) => level >= w.at).flatMap((w) => w.words);

function fillPlay(r) {
  const p = r.play && typeof r.play === 'object' ? r.play : {};
  r.play = {
    ladder: { step: 0, best: 0, runs: 0, ...(p.ladder || {}) },
    boss: { day: null, tries: 0, won: null, ...(p.boss || {}) },
  };
  return r;
}

const bossKeyOf = (week) => BOSSES[((Math.floor((Date.parse(`${week}T00:00:00Z`) - BOSS_EPOCH) / (7 * 86_400_000)) % BOSSES.length) + BOSSES.length) % BOSSES.length];

/** Seconds until the next Lagos midnight, for "try again tomorrow". */
const untilTomorrow = (now) => {
  const day = model.dayOf(now);
  return Math.max(60, Math.ceil((Date.parse(`${day}T00:00:00Z`) + 86_400_000 - 3_600_000 - now) / 1000));
};

/**
 * May this player start `mode` now? Never changes the row.
 * Returns { opponentKey?, ladderStep?, ladderOf? } or { locked: level } / { beaten } / { noTries, retryAfterSeconds }.
 */
function gate(row, mode, now) {
  const r = fillPlay({ ...(row || {}) });
  const level = model.levelOf(r.xp || 0);
  if (mode === 'boss') {
    const day = model.dayOf(now); const week = model.weekOf(day);
    if (r.play.boss.won === week) return { beaten: true };
    const tries = r.play.boss.day === day ? r.play.boss.tries : 0;
    if (tries >= BOSS_TRIES) return { noTries: true, retryAfterSeconds: untilTomorrow(now) };
    return { opponentKey: bossKeyOf(week) };
  }
  const m = MODES.find((x) => x.id === mode);
  if (!m) return { off: true };
  if (level < m.at) return { locked: m.at };
  if (mode === 'ladder') {
    const step = Math.min(r.play.ladder.step || 0, LADDER.length - 1);
    return { opponentKey: LADDER[step], ladderStep: step, ladderOf: LADDER.length };
  }
  return {};
}

/** A boss game started: one of today's tries is used. */
function started(row, mode, now) {
  if (mode !== 'boss') return null;
  const r = fillPlay(row);
  const day = model.dayOf(now);
  r.play.boss = { ...r.play.boss, day, tries: (r.play.boss.day === day ? r.play.boss.tries : 0) + 1 };
  return { row: r };
}

/**
 * After a finished game with a mode (`g.mode`, `g.won`, `g.aiKey`, `g.ladderStep`).
 * Changes `res.row` and `res.gain.tokens` in place.
 */
function afterGame(res, g, now) {
  if (!g.mode) return res;
  const r = fillPlay(collection.fill(res.row));
  const tokens = res.gain.tokens;
  if (g.mode === 'ladder' && Number.isInteger(g.ladderStep)) {
    const L = r.play.ladder;
    // Only the step they were on counts (an old game finishing late changes nothing).
    if (g.ladderStep === (L.step || 0)) {
      if (g.won) {
        const reached = g.ladderStep + 1;
        L.best = Math.max(L.best || 0, reached);
        if (reached >= LADDER.length) {
          L.step = 0; L.runs = (L.runs || 0) + 1;
          tokens.push({ t: 'ladder', step: reached, of: LADDER.length, won: true, top: true });
          collection.earn(r, 'ladder', tokens);
        } else {
          L.step = reached;
          tokens.push({ t: 'ladder', step: reached, of: LADDER.length, won: true, next: LADDER[reached] });
        }
      } else {
        L.best = Math.max(L.best || 0, g.ladderStep);
        L.step = 0; L.runs = (L.runs || 0) + 1;
        tokens.push({ t: 'ladder', step: g.ladderStep, of: LADDER.length, won: false, best: L.best });
      }
    }
  }
  if (g.mode === 'boss' && g.aiKey) {
    const week = model.weekOf(model.dayOf(now));
    if (g.won && r.play.boss.won !== week) {
      r.play.boss.won = week;
      tokens.push({ t: 'boss', key: g.aiKey, won: true });
      collection.giveCard(r, `boss-${g.aiKey}`, tokens);
      collection.earn(r, 'boss', tokens);
    } else if (!g.won) {
      const day = model.dayOf(now);
      const left = Math.max(0, BOSS_TRIES - (r.play.boss.day === day ? r.play.boss.tries : 0));
      tokens.push({ t: 'boss', key: g.aiKey, won: false, left });
    }
  }
  return res;
}

/** What the app shows: ways to play, the ladder, this week's boss, the reaction words. */
function view(row, now) {
  const r = fillPlay({ ...(row || {}) });
  const level = model.levelOf(r.xp || 0);
  const day = model.dayOf(now); const week = model.weekOf(day);
  const tries = r.play.boss.day === day ? r.play.boss.tries : 0;
  return {
    modes: MODES.map((m) => ({ ...m, rules: rulesOf(m.id), open: level >= m.at })),
    ladder: { step: r.play.ladder.step || 0, best: r.play.ladder.best || 0, of: LADDER.length, next: LADDER[Math.min(r.play.ladder.step || 0, LADDER.length - 1)], order: LADDER },
    boss: { key: bossKeyOf(week), week, rules: rulesOf('boss'), beaten: r.play.boss.won === week, triesLeft: Math.max(0, BOSS_TRIES - tries), tries: BOSS_TRIES, ends: model.weekEndsAt(day) },
    words: wordsFor(level),
  };
}

module.exports = { MODES, LADDER, BOSSES, BOSS_TRIES, WORDS, ALL_WORDS, wordsFor, fillPlay, bossKeyOf, gate, started, afterGame, view };
