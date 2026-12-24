const sequelize = require('../config/db');
const { Op } = require('sequelize');
const QuizMatch = require('../models/QuizMatch');
const QuizMatchAnswer = require('../models/QuizMatchAnswer');
const UserQuizStats = require('../models/UserQuizStats');
const questionService = require('./questionService');
const quizWalletService = require('./quizWalletService');
const answerValidationService = require('./answerValidationService');
const suspiciousActivityService = require('./suspiciousActivityService');
const activeUserTracker = require('./activeUserTracker');
// Types of game between people (Category roulette, Speed round, Sudden death).
const gameTypes = require('../modules/gameTypes');

/**
 * Lobby Service
 * 
 * Manages 1v1 challenge creation, wager negotiation, and match execution
 * 
 * Match Flow:
 * 1. User creates challenge with wager amount
 * 2. Funds are escrowed from challenger
 * 3. Opponent can accept, decline, or counter-offer
 * 4. On acceptance, opponent funds are escrowed and match starts
 * 5. Both players answer 10 questions
 * 6. Winner determined by score (then time)
 * 7. Escrowed funds released to winner
 */

const answerTime = require('./answerTime');

class LobbyService {
  /**
   * True for a free practice game against an AI player (modules/quizBots): one
   * of its participants carries isBot. Such a game stakes nothing and never
   * counts toward anyone's record, so endMatch, forfeitMatch and
   * updateUserStats leave money and stats alone for it. Games between people
   * never have this flag, so they behave exactly as before.
   */
  isAiMatch(match) {
    const participants = Array.isArray(match?.participants) ? match.participants : [];
    return participants.some(p => p && p.isBot === true);
  }

  /** An AI game played in turns: the player answers each question first, then the AI. */
  isAiTurnMatch(match) {
    const participants = Array.isArray(match?.participants) ? match.participants : [];
    return participants.some(p => p && p.isBot === true && p.turns === true);
  }

  /**
   * Calculate points for a correct answer based on difficulty and response time
   * @param {string} difficulty - 'easy' | 'medium' | 'hard'
   * @param {number} responseTime - time in seconds
   * @returns {number} points earned
   */
  calculatePoints(difficulty, responseTime) {
    const basePoints = { easy: 5, medium: 8, hard: 12 };
    const base = basePoints[difficulty?.toLowerCase()] || 5;
    const speedBonus = responseTime <= 5 ? 3 : 0;
    return base + speedBonus;
  }

  /**
   * Create a new challenge
   * 
   * @param {number} userId - Challenger user ID
   * @param {number} wagerAmount - Wager in Chuta
   * @param {string} categoryId - Question category UUID
   * @param {number} opponentId - Specific opponent ID (optional)
   * @returns {Promise<{success: boolean, challengeId: string, status: string, escrowAmount: number}>}
   */
  /**
   * Emit a socket event to a specific user if they are connected
   *
   * Fire-and-forget by design: if the user has no live socket the event is
   * dropped. That's correct for transient notices whose value expires with the
   * moment (declines, cancellations, timeouts) — replaying those on a later
   * reconnect would surface stale popups for challenges already resolved.
   * For anything the recipient must not miss, use _emitToUserDurable instead.
   */
  /**
   * The challenge pop-up is open on every screen of the person it was sent
   * to. Once they answer it on one (or it runs out), tell all their screens
   * so the others close instead of offering a challenge that's gone. The
   * screen that accepted ignores it. Best effort: a screen that misses it
   * still drops the pop-up on its next check.
   */
  _closeOnAllScreens(userId, challengeId) {
    try {
      const websocketManager = require('./websocketManager');
      if (userId && websocketManager.io) {
        websocketManager.io.to(websocketManager.userRoom(Number(userId))).emit('challenge_closed', { challengeId });
      }
    } catch (e) {
      console.error('[LobbyService] challenge_closed failed:', e.message);
    }
  }

  /**
   * Close an open challenge and give the challenger their points back. Only
   * one close can win: a decline, a cancel, a counter-offer and the timeout
   * can land at the same moment, and each used to refund on its own. Returns
   * false (nothing done) when it was no longer open. If the refund fails, the
   * challenge is opened again so the timeout still gives the points back.
   */
  async _closeAndRefund(match, status) {
    const [claimed] = await QuizMatch.update(
      { status, completedAt: new Date() },
      { where: { id: match.id, status: 'pending' } }
    );
    if (!claimed) return false;
    const challenger = match.participants[0];
    try {
      await quizWalletService.refundEscrow(match.id, [
        { userId: challenger.userId, amount: challenger.wagerAmount }
      ]);
    } catch (error) {
      await QuizMatch.update({ status: 'pending', completedAt: null }, { where: { id: match.id, status } }).catch(() => {});
      throw error;
    }
    return true;
  }

  /** Accepting lost the race (see acceptChallenge): the points just held come back. */
  async _giveBackAcceptorPoints(matchId, userId, amount) {
    try {
      await quizWalletService.refundEscrow(matchId, [{ userId, amount }]);
    } catch (error) {
      // Rare (the database failing twice in a row), and the points would stay held: make it findable.
      console.error(`[LobbyService] MONEY: could not give back ${amount} to user ${userId} for match ${matchId}:`, error.message);
      throw error;
    }
  }

  _emitToUser(userId, event, payload) {
    try {
      const websocketManager = require('./websocketManager');
      const socket = websocketManager.getUserSocket(Number(userId));
      if (socket) {
        socket.emit(event, payload);
        console.log(`[LobbyService] Emitted '${event}' to user ${userId}`);
      } else {
        console.warn(`[LobbyService] User ${userId} not connected, could not emit '${event}'`);
      }
    } catch (e) {
      console.error(`[LobbyService] Failed to emit '${event}' to user ${userId}:`, e.message);
    }
  }

  /**
   * Emit a socket event to a specific user, queueing it for replay on
   * reconnect if they aren't currently connected.
   *
   * Lobby "online" status is Redis-backed (activeUserTracker) and is a
   * different source of truth from the live socket map, so a user can be
   * listed as challengeable while momentarily holding no socket — mid
   * reconnect, backgrounded on mobile, or briefly dropped. Delivering the
   * inbound challenge with the fire-and-forget path meant the notification was
   * logged and discarded in exactly that window, and since nothing polls for
   * pending challenges over REST, the challenge was then unreachable until it
   * expired and refunded ~60s later. sendOrQueue is the same primitive
   * challenge_accepted / opponent_progress / match_ended already use.
   */
  _emitToUserDurable(userId, event, payload) {
    try {
      require('./websocketManager').sendOrQueue(Number(userId), event, payload);
    } catch (e) {
      console.error(`[LobbyService] Failed to queue '${event}' for user ${userId}:`, e.message);
    }
  }

  async createChallenge(userId, wagerAmount, categoryId, opponentId = null, { counterOf = null, gameType = null } = {}) {
    // Validate wager amount
    if (wagerAmount < 0) {
      throw new Error('Wager amount must be non-negative');
    }

    // A type of game (modules/gameTypes): free, for one player, both at its level.
    if (gameType) {
      await gameTypes.checkChallenge({ type: gameType, wagerAmount, challengerId: userId, opponentId });
      if (gameType === 'roulette') categoryId = null; // a surprise category every question
    }

    // Validate categoryId
    if (!categoryId && gameType !== 'roulette') {
      throw new Error('categoryId is required. Call GET /api/quiz/categories to get valid category IDs.');
    }
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (gameType !== 'roulette' && !uuidRegex.test(categoryId)) {
      throw new Error('categoryId must be a valid UUID. Call GET /api/quiz/categories to get valid category IDs.');
    }

    // If targeting a specific opponent, verify they are currently online
    if (opponentId) {
      const isOnline = await activeUserTracker.isUserActive(opponentId);
      if (!isOnline) {
        throw new Error('This player is not currently online. You can only invite players who are online.');
      }

      // Also verify opponent is not already in an active match
      const activeOpponentMatch = await QuizMatch.findOne({
        where: {
          status: { [Op.in]: ['active', 'pending'] },
          [Op.or]: [
            { challengerId: opponentId },
            sequelize.literal(`participants @> '[{"userId": ${Number(opponentId)}}]'`)
          ]
        }
      });
      if (activeOpponentMatch) {
        throw new Error('This player is already in a match. Please choose another player.');
      }
    }

    // Verify user balance
    const balanceCheck = await quizWalletService.verifyBalance(userId, wagerAmount);
    if (!balanceCheck.sufficient) {
      throw new Error(`Insufficient balance. You have ${balanceCheck.currentBalance} Chuta, need ${wagerAmount} Chuta`);
    }

    // Escrow the wager amount
    const escrowResult = await quizWalletService.escrowFunds(userId, wagerAmount, 'pending');

    // Create match record
    const match = await QuizMatch.create({
      matchType: 'lobby',
      categoryId,
      participants: [
        {
          userId,
          wagerAmount,
          status: 'active',
          score: 0,
          completionTime: null,
          answers: [],
          ...(gameType ? { gameType } : {})
        }
      ],
      questions: [],
      questionStartTimes: {},
      status: 'pending',
      escrowAmount: wagerAmount,
      challengerId: userId,
      opponentId: opponentId,
      expiresAt: new Date(Date.now() + 60 * 1000) // 60 seconds timeout
    });

    // Update match ID in escrow metadata
    await sequelize.query(
      `UPDATE chuta_coin_transactions 
       SET metadata = jsonb_set(metadata, '{matchId}', :matchId::jsonb)
       WHERE id = (
         SELECT id FROM chuta_coin_transactions
         WHERE user_id = :userId 
           AND type = 'match_wager' 
           AND metadata->>'matchId' = 'pending'
         ORDER BY created_at DESC 
         LIMIT 1
       )`,
      {
        replacements: { matchId: `"${match.id}"`, userId },
        type: sequelize.QueryTypes.UPDATE
      }
    );

    // If targeting a specific opponent, notify them via socket
    if (opponentId) {
      const UserQuizStats = require('../models/UserQuizStats');
      const QuizCategory = require('../models/QuizCategory');
      const [challengerStats, category] = await Promise.all([
        UserQuizStats.findOne({ where: { userId }, attributes: ['userId', 'nickname', 'avatarUrl', 'lobbyStats'] }),
        match.categoryId ? QuizCategory.findByPk(match.categoryId, { attributes: ['name'] }) : null
      ]);
      this._emitToUserDurable(opponentId, 'challenge_received', {
        challengeId: match.id,
        challenger: {
          userId,
          nickname: challengerStats?.nickname || `Player_${userId}`,
          avatarUrl: challengerStats?.avatarUrl || null,
          chutaBalance: 0
        },
        categoryName: gameType === 'roulette' ? 'Every question a surprise' : (category?.name || 'Unknown'),
        wagerAmount,
        expiresAt: match.expiresAt,
        // A counter-offer: the challenge of theirs it replaces.
        ...(counterOf ? { counterOf } : {}),
        ...(gameType ? { gameType: gameTypes.publicType(gameType) } : {})
      });
    }

    return {
      success: true,
      challengeId: match.id,
      status: match.status,
      escrowAmount: wagerAmount
    };
  }

  /**
   * Accept a challenge
   * 
   * @param {string} challengeId - Match UUID
   * @param {number} userId - Accepting user ID
   * @returns {Promise<{success: boolean, matchId: string, startTime: Date, questions: Array}>}
   */
  async acceptChallenge(challengeId, userId) {
    const match = await QuizMatch.findByPk(challengeId);

    if (!match) {
      throw new Error('Challenge not found');
    }

    if (match.status !== 'pending') {
      throw new Error('Challenge is no longer available');
    }

    // Check if challenge has expired
    if (new Date() > new Date(match.expiresAt)) {
      await this.expireChallenge(challengeId);
      throw new Error('Challenge has expired');
    }

    const challenger = match.participants[0];

    // Verify not accepting own challenge
    if (challenger.userId === userId) {
      throw new Error('Cannot accept your own challenge');
    }

    // If challenge is for specific opponent, verify
    if (match.opponentId && match.opponentId !== userId) {
      throw new Error('This challenge is for a specific opponent');
    }

    // A type of game: both still need its level (it may have been switched off).
    const gameType = gameTypes.ofMatch(match);
    if (gameType) await gameTypes.checkLevels(gameType, [userId, challenger.userId]);

    // Guard against broken challenges with no category
    if (!match.categoryId && gameType !== 'roulette') {
      await match.update({ status: 'cancelled' });
      throw new Error('This challenge is invalid (no category assigned) and has been cancelled. Please create a new challenge.');
    }

    // Verify user balance
    const wagerAmount = challenger.wagerAmount;
    const balanceCheck = await quizWalletService.verifyBalance(userId, wagerAmount);
    if (!balanceCheck.sufficient) {
      throw new Error(`Insufficient balance. You have ${balanceCheck.currentBalance} Chuta, need ${wagerAmount} Chuta`);
    }

    // Select questions for the match. Before any points are held: if this
    // fails (not enough questions), nothing has to be given back.
    const questions = (gameType && await gameTypes.questions(gameType, match.categoryId))
      || await questionService.selectBalancedQuestions(match.categoryId, 10);
    const questionIds = questions.map(q => q.id);

    // Escrow opponent's wager
    await quizWalletService.escrowFunds(userId, wagerAmount, match.id);

    // Safety parse participants in case Postgres returned it as a string
    const existingParticipants = Array.isArray(match.participants)
      ? match.participants
      : JSON.parse(match.participants || '[]');

    // Add opponent to participants — clean serialize to avoid JSONB issues
    const participants = JSON.parse(JSON.stringify([
      ...existingParticipants,
      {
        userId,
        wagerAmount,
        status: 'active',
        score: 0,
        completionTime: null,
        answers: []
      }
    ]));

    // Initialize question start times — clean serialize to avoid JSONB issues
    const questionStartTimesRaw = {};
    questionIds.forEach(qId => { questionStartTimesRaw[qId] = null; });
    const questionStartTimes = JSON.parse(JSON.stringify(questionStartTimesRaw));

    // Start the game only if the challenge is still open. The check at the top
    // isn't enough on its own: a cancel, a decline, the timeout or a second tap
    // on Accept can land while we hold the points. The game used to start
    // anyway, after the challenger had already been refunded.
    const startedAt = new Date();
    let started = 0;
    try {
      [started] = await QuizMatch.update({
        participants,
        questions: questionIds,
        questionStartTimes,
        status: 'active',
        escrowAmount: wagerAmount * 2,
        startedAt
      }, { where: { id: match.id, status: 'pending' } });
    } catch (error) {
      await this._giveBackAcceptorPoints(match.id, userId, wagerAmount);
      throw error;
    }
    if (!started) {
      await this._giveBackAcceptorPoints(match.id, userId, wagerAmount);
      throw new Error('Challenge is no longer available');
    }

    // Track question usage
    for (const question of questions) {
      await questionService.trackQuestionUsage(question.id);
    }

    // Return questions without correct answers
    const questionsForClient = questions.map(q => ({
      id: q.id,
      questionText: q.questionText,
      options: q.options,
      difficulty: q.difficulty,
      ...(q.categoryName ? { category: q.categoryName } : {})
    }));
    const typeInfo = gameType ? { mode: gameTypes.publicType(gameType) } : {};

    // Fetch challenger's quiz profile for the opponent to display
    const UserQuizStats = require('../models/UserQuizStats');
    const challengerStats = await UserQuizStats.findOne({
      where: { userId: match.challengerId },
      attributes: ['userId', 'nickname', 'avatarUrl']
    });

    // Fetch acceptor's quiz profile for the challenger to display
    const acceptorStats = await UserQuizStats.findOne({
      where: { userId },
      attributes: ['userId', 'nickname', 'avatarUrl']
    });

    // Emit challenge_accepted to the challenger's socket so they navigate to /game
    // Uses sendOrQueue so it's delivered even if challenger briefly disconnected
    try {
      const websocketManager = require('./websocketManager');
      websocketManager.sendOrQueue(match.challengerId, 'challenge_accepted', {
        challengeId: match.id,
        matchId: match.id,
        startTime: startedAt,
        questions: questionsForClient,
        opponent: {
          userId,
          nickname: acceptorStats?.nickname || `Player_${userId}`,
          avatarUrl: acceptorStats?.avatarUrl || null
        },
        ...typeInfo
      });
    } catch (wsError) {
      console.error('[LobbyService] Failed to queue challenge_accepted:', wsError.message);
    }
    this._closeOnAllScreens(userId, match.id);

    // Publish to the app-wide "Live Now" feed. Best-effort presentation only —
    // it must never be able to fail an accepted, escrowed match.
    try {
      require('./websocketManager').liveMatchStarted({
        matchId: match.id,
        matchType: 'lobby',
        players: [
          {
            userId: match.challengerId,
            nickname: challengerStats?.nickname || `Player_${match.challengerId}`,
            avatarUrl: challengerStats?.avatarUrl || null
          },
          {
            userId,
            nickname: acceptorStats?.nickname || `Player_${userId}`,
            avatarUrl: acceptorStats?.avatarUrl || null
          }
        ]
      });
    } catch (feedError) {
      console.error('[LobbyService] Live feed publish failed:', feedError.message);
    }

    return {
      success: true,
      matchId: match.id,
      challengeId: match.id,
      startTime: startedAt,
      questions: questionsForClient,
      challenger: {
        userId: match.challengerId,
        nickname: challengerStats?.nickname || `Player_${match.challengerId}`,
        avatarUrl: challengerStats?.avatarUrl || null
      },
      ...typeInfo
    };
  }

  /**
   * Decline a challenge
   * 
   * @param {string} challengeId - Match UUID
   * @param {number} userId - Declining user ID
   * @returns {Promise<{success: boolean, refundAmount: number}>}
   */
  async declineChallenge(challengeId, userId) {
    const match = await QuizMatch.findByPk(challengeId);

    if (!match) {
      throw new Error('Challenge not found');
    }

    if (match.status !== 'pending') {
      throw new Error('Challenge cannot be declined');
    }

    const challenger = match.participants[0];

    // Verify user is the intended opponent
    if (match.opponentId && match.opponentId !== userId) {
      throw new Error('You are not the intended opponent');
    }

    // Close it and refund the challenger, once.
    if (!(await this._closeAndRefund(match, 'cancelled'))) {
      throw new Error('Challenge cannot be declined');
    }

    // Notify challenger their challenge was declined. Durable: the challenger
    // is sitting on a blocking "waiting for opponent" modal, and their wager
    // has just been refunded. Dropping this because they blipped for a second
    // leaves them staring at that modal with no idea the challenge is dead.
    this._emitToUserDurable(challenger.userId, 'challenge_declined', {
      challengeId: match.id,
      refundAmount: challenger.wagerAmount
    });

    this._closeOnAllScreens(userId, match.id);

    // The bell (never throws).
    require('../modules/quizNotify').safely('challengeDeclined', { challengerId: challenger.userId, opponentId: userId, refund: challenger.wagerAmount });

    return {
      success: true,
      refundAmount: challenger.wagerAmount
    };
  }

  /**
   * Cancel a challenge (by the challenger themselves)
   * 
   * @param {string} challengeId - Match UUID
   * @param {number} userId - Cancelling user ID
   * @returns {Promise<{success: boolean, refundAmount: number}>}
   */
  async cancelChallenge(challengeId, userId) {
    const match = await QuizMatch.findByPk(challengeId);

    if (!match) {
      throw new Error('Challenge not found');
    }

    if (match.status !== 'pending') {
      throw new Error('Challenge cannot be cancelled');
    }

    // Verify user is the challenger
    if (match.challengerId !== userId) {
      throw new Error('Only the creator can cancel this challenge');
    }

    const participant = match.participants[0];

    // Close it and refund the challenger, once.
    if (!(await this._closeAndRefund(match, 'cancelled'))) {
      throw new Error('Challenge cannot be cancelled');
    }

    // Notify opponent if it was a direct challenge. Durable so a queued
    // 'challenge_received' can't outlive the cancellation that voided it —
    // otherwise a reconnecting opponent is shown an invite for a challenge
    // that no longer exists, and accepting it just errors.
    if (match.opponentId) {
      this._emitToUserDurable(match.opponentId, 'challenge_cancelled', {
        challengeId: match.id,
        challengerId: userId
      });
    }

    return {
      success: true,
      refundAmount: participant.wagerAmount
    };
  }

  /**
   * Counter-offer with new wager amount
   * 
   * @param {string} challengeId - Match UUID
   * @param {number} userId - Counter-offering user ID
   * @param {number} newWagerAmount - New wager in Chuta
   * @returns {Promise<{success: boolean, counterOfferId: string}>}
   */
  async counterOffer(challengeId, userId, newWagerAmount) {
    const amount = Number(newWagerAmount);
    if (newWagerAmount === null || newWagerAmount === '' || !Number.isFinite(amount) || amount < 0) {
      throw new Error('Wager amount must be non-negative');
    }

    const originalMatch = await QuizMatch.findByPk(challengeId);

    if (!originalMatch) {
      throw new Error('Challenge not found');
    }

    if (originalMatch.status !== 'pending') {
      throw new Error('Challenge is no longer available');
    }

    const challenger = originalMatch.participants[0];

    // Verify not counter-offering own challenge
    if (challenger.userId === userId) {
      throw new Error('Cannot counter-offer your own challenge');
    }

    // Same rule as declining: only the player it was sent to can answer it.
    if (originalMatch.opponentId && Number(originalMatch.opponentId) !== Number(userId)) {
      throw new Error('You are not the intended opponent');
    }

    // Types of game are free, so there are no points to change.
    if (gameTypes.ofMatch(originalMatch)) {
      throw new Error('This game is free, so there are no points to change. Accept it or decline it.');
    }

    // Verify user balance for new wager
    const balanceCheck = await quizWalletService.verifyBalance(userId, amount);
    if (!balanceCheck.sufficient) {
      throw new Error(`Insufficient balance for counter-offer. You have ${balanceCheck.currentBalance} Chuta, need ${amount} Chuta`);
    }

    // Check the challenger can still get the counter before closing anything,
    // so their challenge isn't closed for a counter that can't be sent.
    if (!(await activeUserTracker.isUserActive(challenger.userId))) {
      throw new Error('This player is not currently online. You can only invite players who are online.');
    }
    const otherMatch = await QuizMatch.findOne({
      attributes: ['id'],
      where: {
        id: { [Op.ne]: originalMatch.id },
        status: { [Op.in]: ['active', 'pending'] },
        [Op.or]: [
          { challengerId: challenger.userId },
          sequelize.literal(`participants @> '[{"userId": ${Number(challenger.userId)}}]'`)
        ]
      }
    });
    if (otherMatch) {
      throw new Error('This player is already in a match. Please choose another player.');
    }

    // Close the original first, and give the challenger their points back, the
    // same way a decline does. Only one closing can win: if a decline, a timeout
    // or another counter got there first, nothing is refunded twice.
    // (It also has to be closed before the counter is sent: while it was still
    // open, the challenger counted as busy and every counter-offer was refused.)
    if (!(await this._closeAndRefund(originalMatch, 'cancelled'))) {
      throw new Error('Challenge is no longer available');
    }
    this._closeOnAllScreens(userId, originalMatch.id);

    // Send the counter-offer back to the challenger, as a challenge of its own.
    let counterMatch;
    try {
      counterMatch = await this.createChallenge(
        userId,
        amount,
        originalMatch.categoryId,
        challenger.userId,
        { counterOf: originalMatch.id }
      );
    } catch (error) {
      // The counter couldn't be sent (they went offline, the balance changed…).
      // Their challenge is already closed and refunded: tell them it was declined.
      this._emitToUserDurable(challenger.userId, 'challenge_declined', {
        challengeId: originalMatch.id,
        refundAmount: challenger.wagerAmount
      });
      throw error;
    }

    await originalMatch.update({ counterOfferId: counterMatch.challengeId }).catch(() => {});

    // Notify original challenger about the counter-offer
    const UserQuizStats = require('../models/UserQuizStats');
    const counterStats = await UserQuizStats.findOne({ where: { userId }, attributes: ['nickname'] });
    // Durable for the same reason as decline: the challenger is blocked on a
    // modal waiting for an answer, and this IS the answer. A counter-offer is
    // also actionable — they need to see it to accept or reject it.
    this._emitToUserDurable(challenger.userId, 'challenge_counter', {
      challengeId: counterMatch.challengeId,
      // The challenge of theirs it answers, so their screen knows it's for them.
      originalChallengeId: originalMatch.id,
      newWagerAmount: amount,
      refundAmount: challenger.wagerAmount,
      opponentNickname: counterStats?.nickname || `Player_${userId}`
    });

    return {
      success: true,
      counterOfferId: counterMatch.challengeId,
      newWagerAmount: amount,
      expiresAt: counterMatch.expiresAt
    };
  }

  /**
   * Submit an answer during a match
   * 
   * @param {string} matchId - Match UUID
   * @param {number} userId - User ID
   * @param {string} questionId - Question UUID
   * @param {string} answerId - Selected answer ('a', 'b', 'c', or 'd')
   * @param {number} clientTimestamp - Client timestamp when answer was submitted
   * @param {Object} [options]
   * @param {number} [options.answerSeconds] - how long the app says the player took (see answerTime.js)
   * @returns {Promise<{success: boolean, correct: boolean, responseTime: number}>}
   */
  async submitAnswer(matchId, userId, questionId, answerId, clientTimestamp, { answerSeconds } = {}) {
    return await QuizMatch.sequelize.transaction(async (t) => {
      // 1. Fetch match with row-level lock to prevent concurrent JSONB overwrites
      const match = await QuizMatch.findByPk(matchId, { lock: t.LOCK.UPDATE, transaction: t });

      if (!match) {
        throw new Error('Match not found');
      }

      if (match.status !== 'active') {
        throw new Error('Match is not active');
      }

      // Verify question belongs to match
      if (!match.questions.includes(questionId)) {
        throw new Error('Invalid question for this match');
      }

      // Verify user is a participant
      const participant = match.participants.find(p => p.userId === userId);
      if (!participant) {
        throw new Error('User is not a participant in this match');
      }

      // Check if already answered this question
      const QuizMatchAnswer = require('../models/QuizMatchAnswer');
      const existingAnswer = await QuizMatchAnswer.findOne({
        where: { matchId, userId, questionId },
        transaction: t
      });

      if (existingAnswer) {
        throw new Error('Question already answered');
      }

      // Get question to check correct answer
      const questionService = require('./questionService');
      const question = await questionService.getQuestionById(questionId, true);

      // Validate timing (10s limit + 2s latency buffer), paced per-participant:
      // question N's clock starts when THIS player's own previous answer
      // landed in this match (or when the match went active, for their first
      // question) — derived from their own QuizMatchAnswer trail, not the old
      // match.questionStartTimes[questionId] stamp, which was set ONCE by
      // whichever player happened to answer first and then shared by both.
      // That let a trailing/late-arriving player's answers get force-timed-out
      // based on their OPPONENT's pace rather than their own, and handed the
      // first submitter of every question a free elapsed-of-zero speed bonus.
      // Mirrors the identical, already-shipped fix in
      // tournamentService.submitAnswer's shared-question round path — same
      // reasoning, same derivation from the participant's own answer history,
      // no new schema needed. match.questionStartTimes is left in the model
      // unused rather than migrated away, matching how
      // QuizTournamentRound.questionStartTimes was already retired the same way.
      //
      // AI games played in turns: a turn starts when the other side has
      // played, so the newest answer by EITHER side sets the clock. Waiting
      // for the AI never uses up the player's time.
      const aiTurns = this.isAiTurnMatch(match);
      const serverTime = Date.now();
      const priorAnswer = await QuizMatchAnswer.findOne({
        where: aiTurns ? { matchId } : { matchId, userId },
        order: [['serverTimestamp', 'DESC']],
        transaction: t
      });
      const questionStartTime = aiTurns
        ? require('../modules/quizBots/brain/pacing').turnStartedAt({
            startedAt: new Date(match.startedAt).getTime(), latest: priorAnswer, questionId
          })
        : priorAnswer
        ? Number(priorAnswer.serverTimestamp)
        : new Date(match.startedAt).getTime();

      const elapsed = Math.max((serverTime - questionStartTime) / 1000, 0);

      // Turn games skip this: nothing is at stake, the app times the player's
      // turn, and the AI may be picking the game up after a server restart.
      if (!aiTurns && elapsed > 12 && answerId.toLowerCase() !== 'timeout') {
         // Even if timeout, we must record the answer as timeout so the game can end
         // If elapsed > 12 but answerId != 'timeout', it's a late submission
         // The client automatically sends 'timeout' after 12 seconds anyway
         console.warn(`[submitAnswer] Late answer from ${userId} for ${questionId}. Treating as incorrect.`);
         answerId = 'timeout'; // Force incorrect
      }

      // Latency, kept for the record.
      const clientTimeInt = Math.floor(Number(clientTimestamp));
      const latency = serverTime - clientTimeInt;

      // How long they really took, shown to both players and used to settle a tie.
      const claimed = Number.isFinite(Number(answerSeconds)) && answerSeconds != null
        ? Number(answerSeconds)
        : latency / 1000;
      const shownAfter = aiTurns ? 0 : priorAnswer ? answerTime.REVEAL_SECONDS : answerTime.INTRO_SECONDS;
      const answeredIn = answerTime.answerSeconds({
        timedOut: answerId.toLowerCase() === 'timeout',
        claimed,
        // The AI runs here on the server, so its own figure is exact.
        measured: participant.isBot ? 0 : elapsed - shownAfter,
        slack: priorAnswer ? 0 : answerTime.FIRST_QUESTION_SLACK
      });

      // Speed points go by how long the player took to answer. The figure above
      // is really the gap before the question appeared: it gave the points to
      // every slow answer, and took them away on question 1 when a page opened
      // slowly.
      const adjustedTime = answeredIn;

      // Check if answer is correct
      const isCorrect = (answerId.toLowerCase() !== 'timeout') && (question.correctAnswer === answerId.toLowerCase());
      console.log(`[submitAnswer] correctAnswer: "${question.correctAnswer}" | answerId: "${answerId.toLowerCase()}" | isCorrect: ${isCorrect}`);

      // Calculate points earned (dynamic scoring)
      let pointsEarned = isCorrect ? this.calculatePoints(question.difficulty, adjustedTime) : 0;

      // A way to play against an AI player (modules/quizBots/modes.js). Only AI
      // games in turns can carry one; every other game skips this entirely.
      const modes = aiTurns ? require('../modules/quizBots/modes') : null;
      const mode = modes ? modes.modeOf(match) : null;
      if (mode && isCorrect) pointsEarned = modes.points(mode, { difficulty: question.difficulty, seconds: adjustedTime, normal: pointsEarned });
      // The same types between people (modules/gameTypes); normal games have none.
      const gameType = aiTurns ? null : gameTypes.ofMatch(match);
      if (gameType && isCorrect) pointsEarned = gameTypes.points(gameType, { difficulty: question.difficulty, seconds: adjustedTime, normal: pointsEarned });

      // Record answer
      const answer = await QuizMatchAnswer.create({
        matchId,
        userId,
        questionId,
        selectedAnswer: answerId.toLowerCase(),
        isCorrect,
        responseTime: adjustedTime,
        clientTimestamp: clientTimeInt || serverTime,
        serverTimestamp: serverTime,
        latency: Math.floor(latency)
      }, { transaction: t });

      if (!Array.isArray(participant.answerTimes)) participant.answerTimes = [];
      participant.answerTimes.push(answeredIn);

      // Once both have answered this question, each can see what the other
      // picked. Before that nothing is shared: it would give the answer away.
      const otherAnswer = match.matchType === 'tournament' ? null : await QuizMatchAnswer.findOne({
        where: { matchId, questionId, userId: { [require('sequelize').Op.ne]: userId } },
        transaction: t
      });
      const other = otherAnswer && match.participants.find(p => p.userId === otherAnswer.userId);
      const otherSeconds = other?.answerTimes?.[(other.answers || []).indexOf(otherAnswer.id)];

      // Update participant's answers array and score with actual points
      participant.answers.push(answer.id);
      participant.score = (participant.score || 0) + pointsEarned;
      match.changed('participants', true); // Force Sequelize to detect JSONB mutation
      await match.save({ transaction: t });

      // Check if match should end inside transaction context
      const allAnswered = match.participants.every(
        p => p.answers.length === match.questions.length
      );
      // Sudden death: it ends as soon as only one of the two misses a question.
      const decided = mode ? modes.endsNow(mode, { isCorrect, otherAnswer })
        : gameType ? gameTypes.endsNow(gameType, { isCorrect, otherAnswer }) : false;

      // Defer side-effects (socket emissions and endMatch) until after transaction commits
      setTimeout(async () => {
        try {
          const websocketManager = require('./websocketManager');
          if (websocketManager.io) {
            const progressPayload = {
              userId,
              questionId,
              score: participant.score,       // cumulative points (not count)
              pointsEarned,                   // points from this answer
              answersCount: participant.answers.length,
              totalQuestions: match.questions.length,
              correct: isCorrect,
              answerSeconds: answeredIn,
              ...(otherAnswer ? { answer: answerId.toLowerCase() } : {})
            };

            // Emit to match room
            websocketManager.io.to(`match:${matchId}`).emit('opponent_progress', progressPayload);

            // Also emit directly to opponent's socket as fallback
            const freshParticipants = match.participants;
            for (const p of freshParticipants) {
              if (p.userId !== userId) {
                websocketManager.sendOrQueue(p.userId, 'opponent_progress', progressPayload);
              }
            }

            // Keep the public "Live Now" feed in step with the same scores the
            // players themselves see. Derived from the payload already built
            // above, so this costs no extra query.
            websocketManager.liveMatchProgress(matchId, {
              userId,
              score: participant.score,
              answersCount: participant.answers.length,
              totalQuestions: match.questions.length
            });
          }

          if (allAnswered || decided) {
            await this.endMatch(matchId);
          }
        } catch (e) {
          console.error('[LobbyService] Post-transaction side effect failed:', e.message);
        }
      }, 0);

      return {
        success: true,
        correct: isCorrect,
        correctAnswer: question.correctAnswer,
        pointsEarned,
        responseTime: adjustedTime,
        answerSeconds: answeredIn,
        // What the other player picked, when they got there first.
        ...(otherAnswer
          ? { opponentAnswer: { answer: otherAnswer.selectedAnswer, correct: !!otherAnswer.isCorrect, answerSeconds: otherSeconds ?? null } }
          : {})
      };
    });
  }

  /**
   * End a match and determine winner
   * 
   * @param {string} matchId - Match UUID
   * @returns {Promise<{success: boolean, winnerId: number, scores: Object, earnings: Object}>}
   */
  async endMatch(matchId) {
    let endedMatch = null;

    const result = await QuizMatch.sequelize.transaction(async (t) => {
      // Use LOCK.UPDATE to serialize concurrent incoming requests to end the match
      const match = await QuizMatch.findByPk(matchId, { lock: t.LOCK.UPDATE, transaction: t });
      endedMatch = match;

      if (!match) {
        throw new Error('Match not found');
      }

      // Idempotency: If already completed, just return quietly
      if (match.status === 'completed') {
        return { success: true, winnerId: match.winnerId, alreadyCompleted: true };
      }

      if (match.status !== 'active') {
        throw new Error('Match is not active');
      }

      // Calculate completion times for each participant
      const answersBy = {};
      for (const participant of match.participants) {
        const answers = await QuizMatchAnswer.findAll({
          where: {
            matchId,
            userId: participant.userId
          },
          order: [['createdAt', 'ASC']],
          transaction: t
        });

        answersBy[participant.userId] = answers;
        if (answers.length > 0) {
          const firstAnswer = answers[0];
          const lastAnswer = answers[answers.length - 1];
          participant.completionTime = new Date(lastAnswer.createdAt) - new Date(firstAnswer.createdAt);
        } else {
          participant.completionTime = Infinity;
        }
      }

      // Determine winner (highest score, then fastest time)
      const [p1, p2] = match.participants;
      let winnerId;

      if (p1.score > p2.score) {
        winnerId = p1.userId;
      } else if (p2.score > p1.score) {
        winnerId = p2.userId;
      } else {
        // Tie on score: the faster player wins. Their own answering time, added
        // up, is the fair measure; completionTime also counts time spent
        // waiting. Tournaments, and games begun before times were kept, use
        // completionTime as they always have.
        const p1Total = answerTime.totalSeconds(p1);
        const p2Total = answerTime.totalSeconds(p2);
        const fair = match.matchType !== 'tournament' && p1Total !== null && p2Total !== null && p1Total !== p2Total;
        const p1Time = fair ? p1Total : p1.completionTime === Infinity ? Infinity : (p1.completionTime || 0);
        const p2Time = fair ? p2Total : p2.completionTime === Infinity ? Infinity : (p2.completionTime || 0);
        winnerId = p1Time <= p2Time ? p1.userId : p2.userId;
      }

      // A way to play against an AI player can decide it instead (sudden death:
      // the one who didn't miss; the boss wins a tie). Only AI games have a mode.
      if (this.isAiMatch(match)) {
        const modes = require('../modules/quizBots/modes');
        const mode = modes.modeOf(match);
        const decided = mode ? modes.winner(mode, match, answersBy) : null;
        if (decided != null) winnerId = decided;
      }
      // The same for the types of game between people (modules/gameTypes).
      const gameType = gameTypes.ofMatch(match);
      if (gameType) {
        const decided = gameTypes.winner(gameType, match, answersBy);
        if (decided != null) winnerId = decided;
      }

      // Tournament matches don't wager per-match (entry fee was collected at
      // registration; prizes are paid out once at tournament completion), so
      // there's no escrow to release here. AI games stake nothing either.
      if (match.matchType !== 'tournament' && !this.isAiMatch(match)) {
        try {
          await quizWalletService.releaseEscrow(matchId, winnerId, match.escrowAmount);
        } catch (escrowError) {
          console.error('[LobbyService] Failed to release escrow in endMatch:', escrowError.message);
        }
      }

      // Update match
      match.changed('participants', true);
      await match.update({
        winnerId,
        status: 'completed',
        completedAt: new Date()
      }, { transaction: t });

      // Update user stats
      try {
        await this.updateUserStats(match);
      } catch (statsError) {
        console.error('[LobbyService] Failed to update user stats in endMatch:', statsError.message);
      }

      const scores = {};
      const earnings = {};
      
      match.participants.forEach(p => {
        scores[p.userId] = {
          correct: p.score,
          totalTime: p.completionTime === Infinity ? 0 : p.completionTime,
          answerSeconds: answerTime.totalSeconds(p),
          score: p.score
        };
        earnings[p.userId] = p.userId === winnerId ? match.escrowAmount : 0;
      });

      // Emit match_ended to both players
      try {
        const websocketManager = require('./websocketManager');
        if (websocketManager.io) {
          const participant1 = match.participants.find(p => p.userId === match.challengerId) || match.participants[0];
          const participant2 = match.participants.find(p => p.userId !== match.challengerId) || match.participants[1];
          
          const payload = {
            matchId,
            winnerId,
            player1Score: participant1?.score ?? 0,
            player2Score: participant2?.score ?? 0,
            player1UserId: participant1?.userId,
            player2UserId: participant2?.userId,
            scores,
            earnings,
            totalTime: Math.max(
              participant1?.completionTime === Infinity ? 0 : (participant1?.completionTime || 0),
              participant2?.completionTime === Infinity ? 0 : (participant2?.completionTime || 0)
            ),
            reason: 'completed'
          };

          websocketManager.io.to(`match:${matchId}`).emit('match_ended', payload);

          // Also send via sendOrQueue for robust delivery to disconnected players returning to game
          websocketManager.sendOrQueue(participant1.userId, 'match_ended', payload);
          if (participant2?.userId) {
            websocketManager.sendOrQueue(participant2.userId, 'match_ended', payload);
          }

          // Retire the card from the public feed — otherwise it keeps
          // advertising a finished game until the staleness sweep catches it.
          websocketManager.liveMatchEnded(matchId, { winnerId });
        }
      } catch (wsError) {
        console.error('[LobbyService] Failed to emit match_ended:', wsError.message);
      }

      return {
        success: true,
        winnerId,
        scores,
        earnings
      };
    });

    // The bell: the winner of a game played for MP hears what landed (never throws).
    if (endedMatch && !result.alreadyCompleted && endedMatch.matchType !== 'tournament' && !this.isAiMatch(endedMatch) && Number(endedMatch.escrowAmount) > 0) {
      const loser = endedMatch.participants.find(p => p.userId !== result.winnerId);
      const winner = endedMatch.participants.find(p => p.userId === result.winnerId);
      if (loser && winner) {
        require('../modules/quizNotify').safely('matchWon', { winnerId: result.winnerId, loserId: loser.userId, amount: Number(endedMatch.escrowAmount), score: `${winner.score} pts to ${loser.score}` });
      }
    }

    // Missions, streak and XP for everyone who finished it (after the game is saved; never throws).
    if (endedMatch && !result.alreadyCompleted) {
      require('../modules/quizClimb').gameEnded(endedMatch, result.winnerId);
    }

    // If this was a tournament knockout match, let the tournament engine know
    // so it can advance the bracket once every match in the round is done.
    // Deferred until after the transaction commits, same pattern as the
    // socket emissions above and submitAnswer's post-commit side effects.
    if (endedMatch && endedMatch.matchType === 'tournament' && !result.alreadyCompleted) {
      setTimeout(() => {
        require('./tournamentService').onTournamentMatchEnded(endedMatch).catch(err => {
          console.error('[LobbyService] onTournamentMatchEnded failed:', err.message);
        });
      }, 0);
    }

    return result;
  }

  /**
   * Forfeit a match
   * 
   * @param {string} matchId - Match UUID
   * @param {number} userId - Forfeiting user ID
   * @returns {Promise<{success: boolean, penaltyAmount: number, winnerId: number}>}
   */
  async forfeitMatch(matchId, userId) {
    const match = await QuizMatch.findByPk(matchId);

    if (!match) {
      throw new Error('Match not found');
    }

    if (match.status !== 'active') {
      throw new Error('Match is not active');
    }

    // Find forfeiting participant
    const forfeitingParticipant = match.participants.find(p => p.userId === userId);
    if (!forfeitingParticipant) {
      throw new Error('User is not a participant');
    }

    // Mark as forfeited
    forfeitingParticipant.status = 'forfeited';

    // Determine winner (the other participant)
    const winnerId = match.participants.find(p => p.userId !== userId).userId;

    // Tournament matches don't wager per-match — nothing to release. AI games stake nothing either.
    if (match.matchType !== 'tournament' && !this.isAiMatch(match)) {
      await quizWalletService.releaseEscrow(matchId, winnerId, match.escrowAmount);
    }

    // Update match
    match.changed('participants', true); // Force Sequelize to detect JSONB mutation
    await match.update({
      winnerId,
      status: 'completed',
      completedAt: new Date()
    });

    // Update user stats
    await this.updateUserStats(match);

    // Emit match_ended to both players in the match room
    try {
      const websocketManager = require('./websocketManager');
      if (websocketManager.io) {
        const p1 = match.participants.find(p => p.userId === match.challengerId) || match.participants[0];
        const p2 = match.participants.find(p => p.userId !== match.challengerId) || match.participants[1];
        websocketManager.io.to(`match:${matchId}`).emit('match_ended', {
          winnerId,
          player1Score: p1?.score ?? 0,
          player2Score: p2?.score ?? 0,
          player1UserId: p1?.userId,
          player2UserId: p2?.userId,
          totalTime: 0,
          reason: 'forfeit'
        });

        // Forfeits end the match without passing through endMatch, so the
        // feed has to be cleaned up here too.
        websocketManager.liveMatchEnded(matchId, { winnerId });
      }
    } catch (wsError) {
      console.error('[LobbyService] Failed to emit match_ended on forfeit:', wsError.message);
    }

    // The bell: the one who stayed wins the MP (never throws).
    if (match.matchType !== 'tournament' && !this.isAiMatch(match) && Number(match.escrowAmount) > 0) {
      require('../modules/quizNotify').safely('matchWon', { winnerId, loserId: userId, amount: Number(match.escrowAmount), score: 'They left the game' });
    }

    if (match.matchType === 'tournament') {
      setTimeout(() => {
        require('./tournamentService').onTournamentMatchEnded(match).catch(err => {
          console.error('[LobbyService] onTournamentMatchEnded (forfeit) failed:', err.message);
        });
      }, 0);
    }

    return {
      success: true,
      penaltyAmount: forfeitingParticipant.wagerAmount,
      winnerId
    };
  }

  /**
   * Expire a challenge (24 hours passed)
   * 
   * @param {string} challengeId - Match UUID
   * @returns {Promise<void>}
   */
  async expireChallenge(challengeId) {
    const match = await QuizMatch.findByPk(challengeId);

    if (!match || match.status !== 'pending') {
      return;
    }

    const challenger = match.participants[0];

    // Close it and refund the challenger, once.
    if (!(await this._closeAndRefund(match, 'expired'))) {
      return;
    }

    // Notify challenger their challenge timed out
    this._emitToUser(challenger.userId, 'challenge_timeout', {
      challengeId: match.id
    });

    // The bell: the player it was sent to missed it (never throws).
    if (match.opponentId) {
      this._closeOnAllScreens(match.opponentId, match.id);
      require('../modules/quizNotify').safely('challengeMissed', { opponentId: match.opponentId, challengerId: challenger.userId, wager: challenger.wagerAmount });
    }
  }

  /**
   * Get available challenges
   * 
   * @param {Object} options - Query options (status, page, limit)
   * @returns {Promise<{challenges: Array, totalCount: number}>}
   */
  /**
   * The challenged player has the challenge on screen. Returns the challenger's
   * id to tell, or null when it isn't an open challenge sent to this player.
   */
  async markChallengeSeen(challengeId, userId) {
    if (typeof challengeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(challengeId)) return null;
    const match = await QuizMatch.findByPk(challengeId, { attributes: ['id', 'status', 'opponentId', 'challengerId', 'expiresAt'] });
    if (!match || match.status !== 'pending' || Number(match.opponentId) !== Number(userId)) return null;
    if (match.expiresAt && new Date(match.expiresAt) <= new Date()) return null;
    return match.challengerId;
  }

  async getChallenges(options = {}) {
    const { status = 'pending', page = 1, limit = 20, excludeUserId = null, onlyForMe = false } = options;
    const offset = (page - 1) * limit;

    const where = {
      matchType: 'lobby',
      status
    };

    if (status === 'pending') {
      where.expiresAt = { [Op.gt]: new Date() };
    }

    // Exclude the requesting user's own challenges AND filter by opponent
    if (excludeUserId) {
      where.challengerId = { [Op.ne]: excludeUserId };
      
      // Board should only show:
      // 1. Public challenges (opponentId is null)
      // 2. Private challenges directed specifically to this user
      where[Op.or] = [
        { opponentId: null },
        { opponentId: excludeUserId }
      ];
      // Only the challenges sent to this player: what the app checks for so a
      // challenge missed live still reaches them.
      if (onlyForMe) {
        delete where[Op.or];
        where.opponentId = excludeUserId;
      }
    }

    const { count, rows } = await QuizMatch.findAndCountAll({
      where,
      limit,
      offset,
      order: [['createdAt', 'DESC']]
    });

    // Enrich with challenger nickname, avatar, and category name
    const UserQuizStats = require('../models/UserQuizStats');
    const QuizCategory = require('../models/QuizCategory');

    // Collect unique challenger IDs and category IDs
    const challengerIds = [...new Set(rows.map(r => r.challengerId).filter(Boolean))];
    const categoryIds = [...new Set(rows.map(r => r.categoryId).filter(Boolean))];

    const [statsRows, categories] = await Promise.all([
      challengerIds.length ? UserQuizStats.findAll({
        where: { userId: { [Op.in]: challengerIds } },
        attributes: ['userId', 'nickname', 'avatarUrl', 'lobbyStats']
      }) : [],
      categoryIds.length ? QuizCategory.findAll({
        where: { id: { [Op.in]: categoryIds } },
        attributes: ['id', 'name']
      }) : []
    ]);

    const statsMap = {};
    statsRows.forEach(s => { statsMap[s.userId] = s; });

    const categoryMap = {};
    categories.forEach(c => { categoryMap[c.id] = c.name; });

    const challenges = rows.map(match => {
      const challenger = statsMap[match.challengerId];
      const wagerAmount = match.participants?.[0]?.wagerAmount ?? match.escrowAmount ?? 0;
      const gameType = gameTypes.ofMatch(match);

      return {
        ...(gameType ? { gameType: gameTypes.publicType(gameType) } : {}),
        id: match.id,
        challengerId: match.challengerId,
        challengerNickname: challenger?.nickname || `Player_${match.challengerId}`,
        challengerAvatar: challenger?.avatarUrl || null,
        challengerWins: challenger?.lobbyStats?.wins || 0,
        challengerLosses: challenger?.lobbyStats?.losses || 0,
        opponentId: match.opponentId || null,
        wagerAmount,
        categoryId: match.categoryId,
        categoryName: gameType === 'roulette' ? 'Every question a surprise' : (categoryMap[match.categoryId] || 'Unknown'),
        status: match.status,
        createdAt: match.createdAt,
        expiresAt: match.expiresAt
      };
    });

    return {
      challenges,
      totalCount: count,
      page,
      totalPages: Math.ceil(count / limit)
    };
  }

  /**
   * Get match details
   * 
   * @param {string} matchId - Match UUID
   * @returns {Promise<Object>} - Match object
   */
  async getMatch(matchId) {
    const match = await QuizMatch.findByPk(matchId);

    if (!match) {
      throw new Error('Match not found');
    }

    return match;
  }

  /**
   * Find an active match for a user (for sync/recovery)
   * 
   * @param {number} userId - User ID
   * @returns {Promise<Object|null>} - Optimized match data for client autostart
   */
  async getActiveMatchForUser(userId) {
    const { Op } = require('sequelize');
    
    // Only consider matches started within the last 30 minutes
    const cutoff = new Date(Date.now() - 30 * 60 * 1000);
    
    // Find most recent active match where user is a participant
    const match = await QuizMatch.findOne({
      where: {
        status: 'active',
        createdAt: { [Op.gte]: cutoff },
        participants: {
          [Op.contains]: [{ userId }]
        }
      },
      order: [['createdAt', 'DESC']]
    });

    if (!match) return null;

    // Build the data the frontend needs to start the game
    return await this.buildChallengeAcceptPayload(match, userId);
  }

  /**
   * Helper to build the match payload for the frontend
   */
  async buildChallengeAcceptPayload(match, userId) {
    const questionService = require('./questionService');
    const UserQuizStats = require('../models/UserQuizStats');

    // Return questions without correct answers
    const questionsForClient = [];
    if (match.questions && match.questions.length > 0) {
      for (const qId of match.questions) {
        try {
          const q = await questionService.getQuestionById(qId);
          if (q) {
            questionsForClient.push({
              id: q.id,
              questionText: q.questionText,
              options: q.options,
              difficulty: q.difficulty
            });
          }
        } catch (e) { console.error('Error fetching question:', e.message); }
      }
    }

    // Determine the opponent (the participant who is NOT the current user).
    // A match with no second participant is not playable — it means the
    // opponent slot was never filled. Returning a synthetic
    // `{ userId: 0, nickname: 'Opponent' }` here (as this used to) dropped the
    // player into a real game against a user that cannot exist, so no answer
    // could ever arrive from "them" and the match hung until the AFK/forfeit
    // sweep resolved it. Refuse instead, and let callers decide what to do.
    const opponentId = match.participants.find(p => p.userId !== userId)?.userId;
    if (!opponentId) {
      console.warn(`[LobbyService] Match ${match.id} has no opponent for user ${userId} — refusing to build a playable payload`);
      return null;
    }

    const opponentStats = await UserQuizStats.findOne({
      where: { userId: opponentId },
      attributes: ['userId', 'nickname', 'avatarUrl']
    });
    // AI players have no quiz profile; their name and picture travel with the match.
    const opponentEntry = match.participants.find(p => p.userId === opponentId) || {};
    const typeInfo = await gameTypes.resumeInfo(match, questionsForClient);

    return {
      ...typeInfo,
      matchId: match.id,
      challengeId: match.id,
      challengerId: match.challengerId, // <-- CRITICAL FIX: Frontend needs this to assign scores!
      startTime: match.startedAt || new Date(),
      questions: questionsForClient,
      // A real opponent with no UserQuizStats row yet is still a real
      // opponent — fall back on their display name only, never their identity.
      opponent: {
        userId: opponentId,
        nickname: opponentStats?.nickname || opponentEntry.nickname || `Player_${opponentId}`,
        avatarUrl: opponentStats?.avatarUrl || opponentEntry.avatarUrl || null,
        ...(opponentEntry.isBot === true ? { isBot: true } : {})
      }
    };
  }

  /**
   * Update user quiz statistics after match completion
   * 
   * @param {Object} match - Match object
   * @returns {Promise<void>}
   */
  async updateUserStats(match) {
    // AI games are free practice: they never count toward anyone's record or
    // the leaderboards, and AI players never get a quiz profile.
    if (this.isAiMatch(match)) return;

    // Get actual answer counts from DB for accuracy
    const totalQuestionsInMatch = Array.isArray(match.questions) ? match.questions.length : 10;

    for (const participant of match.participants) {
      const [stats] = await UserQuizStats.findOrCreate({
        where: { userId: participant.userId },
        defaults: { userId: participant.userId }
      });

      const isWinner = participant.userId === match.winnerId;
      const isForfeited = participant.status === 'forfeited';

      // Get actual correct answer count from DB (source of truth)
      const correctCount = await QuizMatchAnswer.count({
        where: { matchId: match.id, userId: participant.userId, isCorrect: true }
      });

      // Lobby win/loss/wager stats only apply to real 1v1 wagered matches —
      // tournament knockout matches have no per-match wager (entry fee was
      // collected once at registration), so counting them here would
      // pollute lobbyStats.winRate/totalWagered with $0 games.
      const updates = { lastMatchAt: new Date() };

      if (match.matchType !== 'tournament') {
        const lobbyStats = { ...(stats.lobbyStats || {}) };
        lobbyStats.totalMatches = (lobbyStats.totalMatches || 0) + 1;

        if (isWinner) {
          lobbyStats.wins = (lobbyStats.wins || 0) + 1;
          lobbyStats.totalWinnings = (lobbyStats.totalWinnings || 0) + parseFloat(match.escrowAmount || 0);
        } else if (isForfeited) {
          lobbyStats.forfeits = (lobbyStats.forfeits || 0) + 1;
          lobbyStats.totalLosses = (lobbyStats.totalLosses || 0) + parseFloat(participant.wagerAmount || 0);
        } else {
          lobbyStats.losses = (lobbyStats.losses || 0) + 1;
          lobbyStats.totalLosses = (lobbyStats.totalLosses || 0) + parseFloat(participant.wagerAmount || 0);
        }

        lobbyStats.totalWagered = (lobbyStats.totalWagered || 0) + parseFloat(participant.wagerAmount || 0);
        lobbyStats.netProfit = (lobbyStats.totalWinnings || 0) - (lobbyStats.totalLosses || 0);
        lobbyStats.winRate = parseFloat(((lobbyStats.wins || 0) / lobbyStats.totalMatches * 100).toFixed(2));
        updates.lobbyStats = lobbyStats;
      }

      // Overall lifetime accuracy stats apply regardless of match type.
      const overallStats = { ...(stats.overallStats || {}) };
      overallStats.totalQuestions = (overallStats.totalQuestions || 0) + totalQuestionsInMatch;
      overallStats.correctAnswers = (overallStats.correctAnswers || 0) + correctCount;
      overallStats.accuracy = parseFloat(((overallStats.correctAnswers / overallStats.totalQuestions) * 100).toFixed(2));
      updates.overallStats = overallStats;

      await stats.update(updates);
    }
  }
}

module.exports = new LobbyService();
