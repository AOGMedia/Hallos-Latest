'use strict';
/**
 * Ways to play against an AI player (stage 4b): Category roulette, Survival
 * ladder, Speed round, Sudden death, and the Boss of the week.
 *
 * Only AI games can have a mode. It is saved on the AI's participant entry
 * (`mode`, next to isBot and turns), and lobbyService asks these rules only
 * for AI games played in turns. A game between people never carries a mode,
 * so it never reaches anything in this file.
 *
 * Nothing here touches money or stats: AI games stake nothing and never count
 * toward records.
 */
const { Op } = require('sequelize');
const sequelize = require('../../config/db');

const MODES = Object.freeze({
  roulette: { id: 'roulette', name: 'Category roulette', clock: 10, rules: ['10 questions', 'A surprise category every question', 'Normal points'] },
  ladder: { id: 'ladder', name: 'Survival ladder', clock: 10, rules: ['Beat one AI player, meet a harder one', 'Six steps, from Rookie to Genius', 'One loss ends the climb'] },
  speed: { id: 'speed', name: 'Speed round', clock: 5, rules: ['10 questions', '5 seconds each', 'Answer in 3 seconds for double speed points'] },
  sudden: { id: 'sudden', name: 'Sudden death', clock: 10, rules: ['Questions until someone misses', 'Both miss, both go on', 'Gets harder every 5 questions'] },
  boss: { id: 'boss', name: 'Boss of the week', clock: 5, rules: ['5 seconds a question', 'Only hard questions', 'Wins every tie'] },
});

const SUDDEN_QUESTIONS = 20;
const SPEED_FAST_S = 3;

/** The mode of a game, or null. Only an AI player's entry can carry one. */
function modeOf(match) {
  const list = Array.isArray(match?.participants) ? match.participants : [];
  const bot = list.find((p) => p && p.isBot === true);
  return bot && MODES[bot.mode] ? bot.mode : null;
}

/** What the quiz app needs to play a mode. */
const publicMode = (id) => (MODES[id] ? { id, name: MODES[id].name, clock: MODES[id].clock, rules: [...MODES[id].rules] } : null);

/**
 * Points for a right answer. `normal` is what lobbyService.calculatePoints
 * gave; every mode but the Speed round keeps it.
 */
function points(mode, { difficulty, seconds, normal }) {
  if (mode !== 'speed') return normal;
  const base = { easy: 5, medium: 8, hard: 12 }[String(difficulty || '').toLowerCase()] || 5;
  return base + (Number(seconds) <= SPEED_FAST_S ? 6 : 0);
}

/** Sudden death: both have answered this question and only one was right. */
function endsNow(mode, { isCorrect, otherAnswer }) {
  return mode === 'sudden' && !!otherAnswer && !!otherAnswer.isCorrect !== !!isCorrect;
}

/**
 * The winner the mode decides, or null to use the usual rule (score, then time).
 * `answersBy`: userId -> that player's answers ({ questionId, isCorrect }).
 */
function winner(mode, match, answersBy) {
  const [a, b] = match.participants || [];
  if (!a || !b) return null;
  if (mode === 'sudden') {
    const theirs = new Map((answersBy[b.userId] || []).map((x) => [x.questionId, !!x.isCorrect]));
    for (const x of answersBy[a.userId] || []) {
      if (!theirs.has(x.questionId)) continue;
      const mine = !!x.isCorrect;
      if (mine !== theirs.get(x.questionId)) return mine ? a.userId : b.userId;
    }
    return null; // nobody missed alone: points decide
  }
  if (mode === 'boss' && Number(a.score) === Number(b.score)) {
    return (match.participants.find((p) => p.isBot) || {}).userId ?? null;
  }
  return null;
}

/* ---------- Questions ---------- */
const QuizQuestion = () => require('../../models/QuizQuestion');
const QuizCategory = () => require('../../models/QuizCategory');

async function some(where, limit) {
  if (limit <= 0) return [];
  return QuizQuestion().findAll({ where: { ...where, isActive: true }, order: sequelize.random(), limit });
}

/** The questions for one category, in order: `plan` is [[difficulty, count], ...]. Short tiers are filled from the others. */
async function byPlan(categoryId, plan) {
  const picked = [];
  const used = new Set();
  for (const [difficulty, count] of plan) {
    const got = await some({ categoryId, difficulty }, count);
    got.forEach((q) => used.add(q.id));
    picked.push(...got);
  }
  const want = plan.reduce((n, [, c]) => n + c, 0);
  if (picked.length < want) {
    const extra = await some({ categoryId, id: { [Op.notIn]: [...used] } }, want - picked.length);
    picked.push(...extra);
  }
  return picked;
}

/**
 * The questions for a mode, or null to use the usual 10 (questionService).
 * Throws "Insufficient" (shown as "pick another category") when there aren't enough.
 */
async function pickQuestions(mode, categoryId) {
  if (mode === 'sudden') {
    const qs = await byPlan(categoryId, [['easy', 5], ['medium', 5], ['hard', 10]]);
    if (qs.length < 10) throw new Error('Insufficient questions in category');
    return qs;
  }
  if (mode === 'boss') {
    const qs = await byPlan(categoryId, [['hard', 10]]);
    if (qs.length < 10) throw new Error('Insufficient questions in category');
    // Hard ones first; any filled in from easier tiers come last.
    const rank = { hard: 0, medium: 1, easy: 2 };
    return qs.sort((x, y) => (rank[x.difficulty] ?? 1) - (rank[y.difficulty] ?? 1));
  }
  if (mode === 'roulette') {
    const cats = await QuizCategory().findAll({ where: { isActive: true }, attributes: ['id', 'name'], order: sequelize.random(), limit: 12 });
    if (!cats.length) throw new Error('Insufficient questions');
    const names = new Map(cats.map((c) => [c.id, c.name]));
    const pool = await some({ categoryId: { [Op.in]: cats.map((c) => c.id) } }, 120);
    const out = [];
    const seen = new Set();
    // One per category first, then more from any of them.
    for (const q of pool) if (out.length < 10 && !seen.has(q.categoryId)) { seen.add(q.categoryId); out.push(q); }
    for (const q of pool) if (out.length < 10 && !out.includes(q)) out.push(q);
    if (out.length < 10) throw new Error('Insufficient questions');
    out.forEach((q) => { q.categoryName = names.get(q.categoryId) || null; });
    return out;
  }
  return null;
}

module.exports = { MODES, modeOf, publicMode, points, endsNow, winner, pickQuestions, SUDDEN_QUESTIONS, SPEED_FAST_S };
