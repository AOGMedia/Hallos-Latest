'use strict';
/**
 * Types of game between two people: Category roulette, Speed round and
 * Sudden death. The same rules as against an AI player (modules/quizBots/modes.js),
 * which this reuses; the Survival ladder and the Boss need AI players, so they
 * stay AI-only.
 *
 * - A challenge carries its type as `gameType` on the challenger's entry.
 *   A game without it never reaches anything in this file, so normal games
 *   play exactly as before.
 * - Free only, for now: no Morgan Points on these games.
 * - BOTH players must have reached the type's level on the season road (the
 *   climb), the same lock as against the AI, so there is no back door.
 * - They count on the record and leaderboard like any game between people.
 */
const modes = require('../quizBots/modes');

const TYPES = Object.freeze(['roulette', 'speed', 'sudden']);
const isType = (id) => TYPES.includes(id);
const climb = () => require('../quizClimb');

/** The type of a game between people, or null. AI games never have one here. */
function ofMatch(match) {
  const list = Array.isArray(match?.participants) ? match.participants : [];
  if (list.some((p) => p && p.isBot)) return null;
  return isType(list[0]?.gameType) ? list[0].gameType : null;
}

/** What the quiz app needs to show and play a type. */
const publicType = (id) => (isType(id) ? modes.publicMode(id) : null);

/** The season road level that opens a type. */
const levelOf = (id) => climb().play.MODES.find((m) => m.id === id)?.at ?? 1;

const fail = (message, code) => Object.assign(new Error(message), { code });

/** Both (all) of these players must have the type open. Throws a plain-words reason if not. */
async function checkLevels(type, [first, ...others]) {
  const name = modes.MODES[type].name;
  for (const [i, userId] of [first, ...others].entries()) {
    const gate = await climb().modeGate(userId, type);
    if (gate.off) throw fail('This type of game isn’t available right now. Try a normal game.', 'GAME_TYPE_OFF');
    if (gate.locked) {
      throw fail(i === 0
        ? `${name} opens at level ${gate.locked}.`
        : `The other player hasn’t reached level ${gate.locked} yet, so ${name} isn’t open for them.`, 'GAME_TYPE_LOCKED');
    }
  }
}

/** May this challenge have this type? Throws if not. */
async function checkChallenge({ type, wagerAmount, challengerId, opponentId }) {
  if (!isType(type)) throw fail('That type of game doesn’t exist.', 'GAME_TYPE_UNKNOWN');
  if (!opponentId) throw fail('Pick a player to play this type of game with.', 'GAME_TYPE_NEEDS_PLAYER');
  if (Number(wagerAmount) !== 0) throw fail('These games are free for now, so there are no points on them.', 'GAME_TYPE_FREE');
  await checkLevels(type, [challengerId, opponentId]);
}

/** Which types these two can play together: each open only when both have its level. */
async function forPair(userId, otherId) {
  const [mine, theirs] = await Promise.all([userId, otherId].map((id) => Promise.all(TYPES.map((t) => climb().modeGate(id, t)))));
  if ([...mine, ...theirs].some((g) => g.off)) return { off: true, types: [] };
  return {
    off: false,
    types: TYPES.map((id, i) => ({ ...publicType(id), at: levelOf(id), mine: !mine[i].locked, theirs: !theirs[i].locked })),
  };
}

/** The questions for a game of this type (roulette ignores the category). */
const questions = (type, categoryId) => modes.pickQuestions(type, categoryId);

const points = (type, input) => modes.points(type, input);
const endsNow = (type, input) => modes.endsNow(type, input);
const winner = (type, match, answersBy) => modes.winner(type, match, answersBy);

/**
 * For a game picked up again (page reload): its type, and for roulette each
 * question's category, added to `questions` in place. {} for normal games.
 * Never throws: the game is still playable without the extras.
 */
async function resumeInfo(match, questions) {
  const type = ofMatch(match);
  if (!type) return {};
  if (type === 'roulette' && questions.length) {
    try {
      const { Op } = require('sequelize');
      const rows = await require('../../models/QuizQuestion').findAll({
        where: { id: { [Op.in]: questions.map((q) => q.id) } }, attributes: ['id', 'categoryId'],
      });
      const catOf = new Map(rows.map((r) => [r.id, r.categoryId]));
      const cats = await require('../../models/QuizCategory').findAll({
        where: { id: { [Op.in]: [...new Set(rows.map((r) => r.categoryId).filter(Boolean))] } }, attributes: ['id', 'name'],
      });
      const names = new Map(cats.map((c) => [c.id, c.name]));
      questions.forEach((q) => { const name = names.get(catOf.get(q.id)); if (name) q.category = name; });
    } catch (error) {
      console.error('[GameTypes] Categories not added:', error.message);
    }
  }
  return { mode: publicType(type) };
}

module.exports = { TYPES, isType, ofMatch, publicType, levelOf, checkLevels, checkChallenge, forPair, questions, points, endsNow, winner, resumeInfo };
