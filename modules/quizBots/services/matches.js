const { Op } = require('sequelize');
const sequelize = require('../../../config/db');
const QuizMatch = require('../../../models/QuizMatch');
const QuizCategory = require('../../../models/QuizCategory');
const questionService = require('../../../services/questionService');
const settings = require('../settings');
const accounts = require('./accounts');
const roster = require('../personas/roster');
const { TURN_REVEAL_MS } = require('../brain/pacing');
const storage = require('../storage/ensureTables');
const { errors } = require('../errors');
const modes = require('../modes');

/**
 * Starting an AI game.
 *
 * The game is an ordinary 1v1 lobby match (quiz_matches), so everything after
 * the start (answers, scoring, live updates, the end, the results screen) runs
 * through exactly the code human games use. What makes it an AI game:
 *   - the AI player's entry in `participants` carries isBot: true (lobbyService
 *     then skips money and stats for the match)
 *   - nothing is staked: escrow is 0 and no ledger row is written
 *   - a quiz_bot_matches row, which the runtime uses to play the AI side
 *   - it is never put on the public Live Now feed
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUESTIONS_PER_MATCH = 10;

/** Is the feature usable at all right now? Throws the "taking a break" error if not. */
function assertOpen() {
  if (!storage.isReady() || !settings.isEnabled()) throw errors.off();
}

/** The AI players a person can pick, with their accounts. Empty when the feature is off. */
function listOpponents() {
  if (!storage.isReady() || !settings.isEnabled()) return [];
  return roster.PERSONAS
    .map((p) => ({ persona: p, userId: accounts.userIdFor(p.key) }))
    .filter((x) => x.userId)
    .map((x) => roster.publicPersona(x.persona, x.userId));
}

/** How many AI games this person started in the last hour, and when the oldest of them leaves the window. */
async function hourlyUsage(humanId, transaction) {
  const [rows] = await sequelize.query(
    `SELECT COUNT(*)::int AS used, MIN(created_at) AS oldest
       FROM quiz_bot_matches
      WHERE human_user_id = :humanId AND created_at > now() - interval '1 hour'`,
    { replacements: { humanId }, transaction }
  );
  return { used: rows[0]?.used || 0, oldest: rows[0]?.oldest ? new Date(rows[0].oldest) : null };
}

/** The limits shown to the player in the lobby (never fails the lobby). */
async function limitsFor(humanId) {
  const perHour = Number(settings.setting('games_per_hour'));
  try {
    const { used } = await hourlyUsage(humanId);
    return { perHour, usedThisHour: used, remaining: Math.max(0, perHour - used) };
  } catch {
    return { perHour, usedThisHour: null, remaining: null };
  }
}

/** Every game or open challenge this person is in. */
async function activeMatchesOf(humanId, transaction) {
  return QuizMatch.findAll({
    where: {
      status: { [Op.in]: ['active', 'pending'] },
      [Op.or]: [
        { challengerId: humanId },
        sequelize.literal(`participants @> '[{"userId": ${Number(humanId)}}]'`),
      ],
    },
    attributes: ['id', 'status'],
    limit: 5,
    transaction,
  });
}

/** The ids, among `matchIds`, that are this person's own AI games. */
async function ownAiGames(humanId, matchIds, transaction) {
  if (!matchIds.length) return new Set();
  const [rows] = await sequelize.query(
    'SELECT match_id FROM quiz_bot_matches WHERE human_user_id = :humanId AND match_id IN (:matchIds)',
    { replacements: { humanId, matchIds }, transaction }
  );
  return new Set(rows.map((r) => r.match_id));
}

/**
 * Closes an AI game the person left behind, so asking for a new one just works.
 * They walked away from it, so it ends as their forfeit; nothing is at stake
 * and AI games don't count towards stats.
 */
async function closeLeftBehind(matchId, humanId) {
  try {
    await require('../../../services/lobbyService').forfeitMatch(matchId, humanId);
  } catch (error) {
    if (!/not active|not found/i.test(String(error.message))) throw error;
  }
}

/**
 * Starts a game between a person and an AI player.
 * @returns the same shape the quiz app gets when a human accepts a challenge,
 *          plus opponent.isBot, so the existing game screen plays it unchanged.
 */
async function startMatch(humanId, { opponentKey, categoryId, turns = false, mode = null }) {
  assertOpen();
  humanId = Number(humanId);

  // A way to play (modes.js). The climb says whether it's open to this player
  // and, for the ladder and the boss, who they play. Modes are played in turns.
  let gate = null;
  if (mode != null) {
    if (!modes.MODES[mode]) throw errors.badMode();
    gate = await modeGate(humanId, mode);
    if (gate.opponentKey) opponentKey = gate.opponentKey;
    turns = true;
  }

  const persona = roster.byKey(opponentKey);
  const botUserId = persona ? accounts.userIdFor(persona.key) : null;
  if (!persona || !botUserId) throw errors.unknownOpponent();
  // Category roulette picks its own categories, one per question.
  const roulette = mode === 'roulette';
  let category = null;
  if (!roulette) {
    if (!categoryId || !UUID.test(String(categoryId))) throw errors.badCategory();
    category = await QuizCategory.findByPk(categoryId, { attributes: ['id', 'name', 'isActive'] });
    if (!category || category.isActive === false) throw errors.badCategory();
  }

  // Picked before taking the lock: it only reads, and can be slow.
  let questions;
  try {
    questions = (mode && await modes.pickQuestions(mode, categoryId))
      || await questionService.selectBalancedQuestions(categoryId, QUESTIONS_PER_MATCH);
  } catch (error) {
    if (/Insufficient/i.test(error.message)) throw errors.thinCategory();
    throw error;
  }
  if (roulette) {
    categoryId = questions[0].categoryId;
    category = { id: null, name: modes.MODES.roulette.name };
  }

  const startedAt = new Date();
  const match = await sequelize.transaction(async (transaction) => {
    // One start at a time per person, so a double tap can't open two games or slip past the hourly limit.
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(\'quiz_bots_start\'), :humanId)', {
      replacements: { humanId }, transaction,
    });

    // A game with a person, or an open challenge, still blocks. An AI game they
    // left behind doesn't: it is closed below, once the new game is allowed.
    const current = await activeMatchesOf(humanId, transaction);
    const mine = await ownAiGames(humanId, current.filter((m) => m.status === 'active').map((m) => m.id), transaction);
    const blocking = current.find((m) => !mine.has(m.id));
    if (blocking) throw errors.inMatch(blocking.id);

    const perHour = Number(settings.setting('games_per_hour'));
    const usage = await hourlyUsage(humanId, transaction);
    if (usage.used >= perHour) {
      const retry = usage.oldest ? Math.ceil((usage.oldest.getTime() + 3600 * 1000 - Date.now()) / 1000) : 3600;
      throw errors.hourlyLimit(Math.max(60, retry));
    }

    const [[{ live }]] = await sequelize.query(
      "SELECT COUNT(*)::int AS live FROM quiz_bot_matches WHERE status = 'active'",
      { transaction }
    );
    if (live >= Number(settings.setting('live_max'))) throw errors.busy();

    for (const oldId of mine) await closeLeftBehind(oldId, humanId);

    const created = await QuizMatch.create({
      matchType: 'lobby',
      categoryId,
      participants: [
        { userId: humanId, wagerAmount: 0, status: 'active', score: 0, completionTime: null, answers: [] },
        {
          userId: botUserId, wagerAmount: 0, status: 'active', score: 0, completionTime: null, answers: [],
          // Read by lobbyService (no money, no stats) and by anything that shows the opponent.
          isBot: true, personaKey: persona.key, nickname: persona.name, avatarUrl: persona.avatarUrl,
          // The player answers first, then the AI (lobbyService.isAiTurnMatch, brain/pacing.js).
          ...(turns ? { turns: true } : {}),
          // A way to play (modes.js); the ladder also keeps which step this is.
          ...(mode ? { mode } : {}),
          ...(gate?.ladderStep != null ? { ladderStep: gate.ladderStep } : {}),
        },
      ],
      questions: questions.map((q) => q.id),
      questionStartTimes: Object.fromEntries(questions.map((q) => [q.id, null])),
      status: 'active',
      escrowAmount: 0,
      startedAt,
      challengerId: humanId,
      opponentId: botUserId,
      expiresAt: null,
    }, { transaction });

    await sequelize.query(
      `INSERT INTO quiz_bot_matches (match_id, persona_key, bot_user_id, human_user_id, category_id)
       VALUES (:matchId, :personaKey, :botUserId, :humanId, :categoryId)`,
      { replacements: { matchId: created.id, personaKey: persona.key, botUserId, humanId, categoryId }, transaction }
    );
    return created;
  });

  // Same bookkeeping a human match does; never fails the start.
  for (const q of questions) {
    questionService.trackQuestionUsage(q.id).catch((e) => console.error('[QuizBots] Question usage not counted:', e.message));
  }

  // The boss try is used once the game has really started (never fails the start).
  if (mode) modeStarted(humanId, mode, match.id);

  // The AI side starts playing now. A failure here is picked up by the runtime's sweep within seconds.
  require('../runtime/runner').adopt(match.id).catch((e) => console.error(`[QuizBots] Runtime didn't pick up ${match.id} yet:`, e.message));

  return {
    matchId: match.id,
    challengeId: match.id,
    challengerId: humanId,
    startTime: startedAt,
    category: { id: category.id, name: category.name },
    questions: questions.map((q) => ({ id: q.id, questionText: q.questionText, options: q.options, difficulty: q.difficulty, ...(roulette ? { category: q.categoryName } : {}) })),
    opponent: roster.publicPersona(persona, botUserId),
    // Only for a way to play, so every other game's answer is as it was.
    ...(mode ? { mode: { ...modes.publicMode(mode), ...(gate?.ladderStep != null ? { step: gate.ladderStep + 1, of: gate.ladderOf } : {}) } } : {}),
    // Only when asked for, so an older quiz app keeps the side-by-side game it knows.
    ...(turns ? { turns: { revealMs: TURN_REVEAL_MS } } : {}),
  };
}

/**
 * Asks the climb (modules/quizClimb) whether this player can play `mode` now.
 * Throws the error to show; returns { opponentKey?, ladderStep?, ladderOf? }.
 */
async function modeGate(humanId, mode) {
  let climb;
  try { climb = require('../../quizClimb'); } catch { throw errors.badMode(); }
  const gate = await climb.modeGate(humanId, mode);
  if (!gate || gate.off) throw errors.badMode();
  if (gate.locked) throw errors.modeLocked(gate.locked);
  if (gate.beaten) throw errors.bossBeaten();
  if (gate.noTries) throw errors.noBossTries(gate.retryAfterSeconds);
  return gate;
}
function modeStarted(humanId, mode, matchId) {
  try { require('../../quizClimb').modeStarted(humanId, mode, matchId); } catch (error) { console.error('[QuizBots] Mode start not noted:', error.message); }
}

module.exports = { startMatch, listOpponents, limitsFor, assertOpen };
