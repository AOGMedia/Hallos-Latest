const sequelize = require('../../../config/db');
const QuizMatch = require('../../../models/QuizMatch');
const QuizQuestion = require('../../../models/QuizQuestion');
const QuizCategory = require('../../../models/QuizCategory');
const QuizMatchAnswer = require('../../../models/QuizMatchAnswer');
const lobbyService = require('../../../services/lobbyService');
const roster = require('../personas/roster');
const { buildPlan } = require('../brain/plan');
const { answerDueAt, catchUpAnswer, turnAnswer, reportedSeconds, INTRO_MS } = require('../brain/pacing');
const knowledge = require('../knowledge');

/**
 * Plays the AI side of one game.
 *
 * Everything it needs can be rebuilt from the database (the plan in
 * quiz_bot_matches, both players' answers in quiz_match_answers), so a server
 * restart, or another server taking over, carries the game on where it was.
 *
 * It answers through lobbyService.submitAnswer, the same call a person's answer
 * goes through, so scoring, live updates and the end of the game are shared.
 */

const KNOWLEDGE_WAIT_MS = 2500; // fits inside the challenge intro, so the plan is ready before question 1
const PLAYER_GONE_MS = 60 * 1000; // no answer from the player for this long: they left
const AI_STALL_MS = 45 * 1000; // the player has finished and the AI still hasn't, this long after: close the game as it stands
const GAME_MAX_MS = 15 * 60 * 1000; // a normal game takes about 2 to 3 minutes
const PLAYER_REFRESH_MS = 3000; // while waiting for the player, also read their answers from the database
const RETRY_MS = 1000;
const MAX_RETRIES = 3;

class MatchActor {
  constructor(matchId, { onFinished }) {
    this.matchId = matchId;
    this.onFinished = onFinished;
    this.timer = null;
    this.busy = false;
    this.finished = false;
    this.retries = 0;
    this.lastPlayerRefresh = 0;
  }

  /** Reads the game and gets the plan ready. False when there is nothing to play. */
  async load() {
    const [rows] = await sequelize.query(
      'SELECT persona_key, bot_user_id, human_user_id, category_id, plan, status FROM quiz_bot_matches WHERE match_id = :id',
      { replacements: { id: this.matchId } }
    );
    const row = rows[0];
    if (!row || row.status !== 'active') return false;

    const match = await QuizMatch.findByPk(this.matchId, { attributes: ['id', 'status', 'startedAt', 'questions', 'categoryId', 'participants'] });
    if (!match || match.status !== 'active') {
      await this.finish(match ? match.status : 'missing');
      return false;
    }

    this.persona = roster.byKey(row.persona_key);
    if (!this.persona) {
      // A player removed from the roster mid-game: the person wins by forfeit rather than waiting.
      await this.endForPlayer('unknown_persona', Number(row.bot_user_id));
      return false;
    }
    // The boss of the week plays at Genius level, whoever it is (modes.js).
    if (require('../modes').modeOf(match) === 'boss') {
      this.persona = Object.freeze({ ...this.persona, level: 'genius', speed: Math.min(this.persona.speed || 1, 0.85), impulsive: 0.05 });
    }
    this.botUserId = Number(row.bot_user_id);
    this.humanUserId = Number(row.human_user_id);
    this.startedAt = new Date(match.startedAt).getTime();
    this.questionIds = Array.isArray(match.questions) ? match.questions : [];
    this.takesTurns = lobbyService.isAiTurnMatch(match);
    this.plan = row.plan || (await this.makePlan(match));
    await this.refreshProgress();
    this.loaded = true;
    return true;
  }

  async makePlan(match) {
    const [questions, category] = await Promise.all([
      QuizQuestion.findAll({ where: { id: this.questionIds }, attributes: ['id', 'questionText', 'options', 'difficulty', 'correctAnswer'] }),
      match.categoryId ? QuizCategory.findByPk(match.categoryId, { attributes: ['name'] }) : null,
    ]);
    const byId = new Map(questions.map((q) => [q.id, q]));
    const ordered = this.questionIds.map((id) => byId.get(id)).filter(Boolean);

    let known = new Map();
    try {
      // Only the question and its options are ever shared; never the right answer or anything about the player.
      known = await knowledge.getKnowledge(
        ordered.map((q) => ({ id: q.id, questionText: q.questionText, options: q.options, difficulty: q.difficulty })),
        { deadlineMs: KNOWLEDGE_WAIT_MS }
      );
    } catch (error) {
      console.error('[QuizBots] Knowledge lookup failed; playing from the built-in brain:', error.message);
    }

    const plan = buildPlan({
      persona: this.persona,
      categoryName: category?.name,
      questions: ordered.map((q) => ({ id: q.id, difficulty: q.difficulty, correctAnswer: q.correctAnswer, options: q.options })),
      knowledge: known,
      seed: this.matchId,
    });

    // Saved once: if another server saved one first, that one is used, so both sides of a handover agree.
    const [saved] = await sequelize.query(
      `UPDATE quiz_bot_matches SET plan = COALESCE(plan, CAST(:plan AS JSONB)) WHERE match_id = :id RETURNING plan`,
      { replacements: { id: this.matchId, plan: JSON.stringify(plan) } }
    );
    return saved[0]?.plan || plan;
  }

  /** Both players' progress, from what was recorded. */
  async refreshProgress() {
    const answers = await QuizMatchAnswer.findAll({
      where: { matchId: this.matchId },
      attributes: ['userId', 'serverTimestamp'],
      order: [['serverTimestamp', 'ASC']],
    });
    const times = (userId) => answers.filter((a) => Number(a.userId) === userId).map((a) => Number(a.serverTimestamp));
    const mine = times(this.botUserId);
    this.botAnswered = mine.length;
    this.lastBotAnswerAt = mine.length ? mine[mine.length - 1] : null;
    this.humanAnsweredAt = times(this.humanUserId);
    this.lastPlayerRefresh = Date.now();
  }

  get done() {
    return !this.plan || this.botAnswered >= this.plan.steps.length;
  }

  schedule() {
    if (this.finished || this.busy) return;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.done) return; // all answered: the game ends when the player finishes (or leaves)

    const step = this.plan.steps[this.botAnswered];
    const timing = {
      index: this.botAnswered,
      startedAt: this.startedAt,
      lastBotAnswerAt: this.lastBotAnswerAt,
      humanAnsweredAt: this.humanAnsweredAt,
      step,
    };
    // The player has finished and is waiting on the results: catch up, same score.
    // In turns there is nothing to catch up on, and the last answer is watched like the rest.
    const playerDone = this.humanAnsweredAt.length >= this.plan.steps.length;
    // In turns the AI is only ever on the player's current question. If it fell
    // behind (a slow moment, a restart), it plays the missed ones at once, then
    // takes the current one as a normal turn the player watches.
    const behind = this.humanAnsweredAt.length - this.botAnswered;
    const catchUp = this.takesTurns ? behind > 1 : playerDone;
    const due = catchUp ? catchUpAnswer(timing) : this.takesTurns ? turnAnswer(timing) : answerDueAt(timing);
    this.due = due;
    if (due.dueAt === undefined) return; // the player's turn: scheduled again when they answer
    this.timer = setTimeout(() => this.fire(), Math.max(0, due.dueAt - Date.now()));
  }

  async fire() {
    if (this.finished || this.busy || this.done) return;
    this.busy = true;
    this.timer = null;
    const step = this.plan.steps[this.botAnswered];
    try {
      const now = Date.now();
      const clientTimestamp = this.due?.catchingUp
        ? this.due.clientTimestamp
        : now - reportedSeconds(now, this.due?.viewAt) * 1000;
      const answerSeconds = this.due?.catchingUp ? this.due.seconds : Math.max(0, now - (this.due?.viewAt ?? now)) / 1000;
      await lobbyService.submitAnswer(this.matchId, this.botUserId, step.questionId, step.option, clientTimestamp, { answerSeconds });
      this.botAnswered += 1;
      this.lastBotAnswerAt = Date.now();
      this.retries = 0;
    } catch (error) {
      const message = String(error.message || '');
      if (/not active|not found/i.test(message)) {
        this.busy = false;
        await this.finish('ended');
        return;
      }
      if (/already answered/i.test(message)) {
        await this.refreshProgress().catch(() => {});
      } else {
        this.retries += 1;
        require('../services/refusals').noteAiFailed();
        console.error(`[QuizBots] Answer for ${this.matchId} failed (try ${this.retries}):`, message);
        if (this.retries >= MAX_RETRIES) await this.refreshProgress().catch(() => {});
        this.busy = false;
        this.timer = setTimeout(() => this.schedule(), RETRY_MS);
        return;
      }
    }
    this.busy = false;
    this.schedule();
  }

  /** The player answered (from the server-side player events). */
  onPlayerAnswered(answersCount, at = Date.now()) {
    if (!this.loaded || this.finished || !Number.isInteger(answersCount) || answersCount < 1) return;
    for (let i = this.humanAnsweredAt.length; i < answersCount; i++) this.humanAnsweredAt[i] = at;
    if (!this.busy) this.schedule();
  }

  /** The game ended normally (from the server-side player events). */
  onEnded() {
    return this.finish('completed');
  }

  /**
   * Called by the runner every few seconds: catches what events can't.
   * `matchStatus` is the game's current status, read by the runner for all its
   * games in one query (undefined when it wasn't read this time).
   */
  async tick(now = Date.now(), matchStatus) {
    if (!this.loaded || this.finished || this.closing) return;

    // Forfeits end a game without telling the AI.
    if (matchStatus !== undefined && matchStatus !== 'active') return this.finish(matchStatus || 'missing');

    const total = this.plan?.steps.length || 0;
    const playerDone = this.humanAnsweredAt.length >= total;
    const lastSeen = Math.max(this.startedAt + INTRO_MS, ...this.humanAnsweredAt.filter(Number.isFinite));

    // Checked even while an answer is being sent, so a stuck answer can't keep the game open.
    if (playerDone) {
      // The player is on the results screen waiting for the AI: never leave them there.
      if (!this.done && now - lastSeen > AI_STALL_MS) return this.closeAsIs('ai_stalled');
      if (now - this.startedAt > GAME_MAX_MS) return this.closeAsIs('too_long');
    } else {
      if (now - lastSeen > PLAYER_GONE_MS) return this.endForPlayer('player_left', this.humanUserId);
      if (now - this.startedAt > GAME_MAX_MS) return this.endForPlayer('too_long', this.humanUserId);
    }
    if (this.busy) return;

    // Answers recorded on another server don't reach this one as events.
    if (this.due?.waitingForPlayer && now - this.lastPlayerRefresh >= PLAYER_REFRESH_MS) {
      const before = this.humanAnsweredAt.length;
      await this.refreshProgress();
      if (this.humanAnsweredAt.length !== before) this.schedule();
    }

    if (!this.timer && !this.done) this.schedule();
  }

  /** Ends the game with `loserId` forfeiting, through the normal forfeit path. */
  async endForPlayer(reason, loserId) {
    try {
      await lobbyService.forfeitMatch(this.matchId, loserId);
    } catch (error) {
      if (!/not active|not found/i.test(String(error.message))) {
        console.error(`[QuizBots] Couldn't close ${this.matchId} (${reason}):`, error.message);
        return; // tried again on the next tick
      }
    }
    await this.finish(reason);
  }

  /**
   * Ends the game with the scores as they stand (the AI couldn't finish its side).
   * Nothing is at stake in an AI game, so this only settles the result.
   */
  async closeAsIs(reason) {
    if (this.closing) return;
    this.closing = true;
    try {
      await lobbyService.endMatch(this.matchId);
    } catch (error) {
      if (!/not active|not found/i.test(String(error.message))) {
        console.error(`[QuizBots] Couldn't settle ${this.matchId} (${reason}):`, error.message);
        this.closing = false; // tried again on the next tick
        return;
      }
    }
    console.warn(`[QuizBots] Settled ${this.matchId} as it stood (${reason}).`);
    await this.finish(reason);
  }

  /** Stops playing here without ending the game (another server took it over). */
  stop() {
    this.finished = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  async finish(reason) {
    if (this.finished && this.endReason) return;
    this.stop();
    this.endReason = reason;
    try {
      await sequelize.query(
        `UPDATE quiz_bot_matches
            SET status = 'ended', end_reason = :reason, ended_at = now(), runner_id = NULL, lease_until = NULL
          WHERE match_id = :id AND status = 'active'`,
        { replacements: { id: this.matchId, reason: String(reason).slice(0, 20) } }
      );
    } catch (error) {
      console.error(`[QuizBots] Couldn't mark ${this.matchId} ended (the sweep retries):`, error.message);
    } finally {
      this.onFinished?.(this);
    }
  }
}

module.exports = { MatchActor, PLAYER_GONE_MS, GAME_MAX_MS, AI_STALL_MS };
