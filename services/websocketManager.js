const socketIO = require('socket.io');
const jwt = require('jsonwebtoken');
const lobbyService = require('./lobbyService');
const activeUserTracker = require('./activeUserTracker');
const quizRateLimiter = require('../middleware/quizRateLimiter');

/**
 * WebSocket Manager
 * 
 * Manages real-time communication for quiz matches and tournaments
 * Features:
 * - Authentication
 * - Room-based messaging
 * - Heartbeat monitoring
 * - Reconnection handling
 * - Match and tournament events
 * - Active user tracking
 */

class WebSocketManager {
  constructor() {
    this.io = null;
    this.connectedUsers = new Map(); // userId -> { socketId, lastHeartbeat }
    this.userSockets = new Map(); // socketId -> userId
    this.matchRooms = new Map(); // matchId -> Set of socketIds
    this.tournamentRooms = new Map(); // tournamentId -> Set of socketIds
    this.disconnectedUsers = new Map(); // userId -> { disconnectedAt, matchId, tournamentId }
    this.reconnectionTimers = new Map(); // userId -> timeoutId
    this.pendingEvents = new Map(); // userId -> Array of { event, payload } to emit on reconnect
    this.RECONNECTION_GRACE_PERIOD = 60000; // 60 seconds — generous for mobile users
    // Tournament forfeits are higher-stakes than a casual 1v1 lobby match (real
    // entry fees, and there's no opponent actively waiting on this one specific
    // person the way a 1v1 match has) and the effective worst case before this
    // timer even starts already includes Socket.IO's own ~60s pingTimeout for a
    // silent connection drop — so a flat 60s on top of that (up to ~120s total,
    // irreversible once it fires) was too tight for normal mobile conditions
    // (OS backgrounding, a brief dead zone, a carrier handoff). This is
    // intentionally separate from RECONNECTION_GRACE_PERIOD rather than just
    // raising that constant, since a 1v1 lobby opponent genuinely is waiting
    // and shouldn't inherit a longer wait meant for tournament stakes.
    this.TOURNAMENT_RECONNECTION_GRACE_PERIOD = 150000; // 150 seconds

    // Public "Live Now" feed — matchId -> live match card. In-memory on
    // purpose: this is presentation state, cheap to rebuild and worthless
    // once stale, so it must never be treated as a source of truth (the
    // authoritative record is always the QuizMatch row). A process restart
    // simply empties the feed and it refills as matches progress.
    this.liveMatches = new Map();
    this.LIVE_MATCH_STALE_MS = 15 * 60 * 1000; // drop anything not updated in 15m

    // Recently-finished matches, newest first, so the lobby's "Live Now"
    // section still has something real to show when nothing is being played.
    // Hard-capped and age-bounded: this array is the only structure here that
    // grows on a per-match basis, so it must never be allowed to accumulate
    // unbounded on a long-running process.
    this.recentResults = [];
    this.RECENT_RESULTS_MAX = 20;
    this.RECENT_RESULTS_MAX_AGE_MS = 60 * 60 * 1000; // an hour old stops being "recent"

    // Players that live on the server (AI players, modules/quizBots): userId ->
    // handler(event, payload). They never hold a socket, so sendOrQueue hands
    // them the event directly instead of queueing it for a reconnect that will
    // never come. Empty unless that module registers someone.
    this.serverPlayers = new Map();
  }

  /** Delivers this user's events to `handler(event, payload)` instead of a socket. */
  registerServerPlayer(userId, handler) {
    if (typeof handler !== 'function') return;
    this.serverPlayers.set(Number(userId), handler);
  }

  /**
   * Initialize Socket.io server
   * 
   * @param {Object} server - HTTP server instance
   */
  initialize(server) {
    this.io = socketIO(server, {
      cors: {
        origin: [
          'https://www.hallos.net',
          'https://hallos.net',
          'https://www.quiz.hallos.net',
          'http://localhost:3000',
          'http://localhost:3001'
        ],
        credentials: true,
        methods: ['GET', 'POST']
      },
      pingTimeout: 60000,
      pingInterval: 25000
    });

    // Authentication middleware
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.replace('Bearer ', '');

        if (!token) {
          return next(new Error('Authentication required'));
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET_KEY);
        if (require('./suspensionService').isSuspended(decoded.id || decoded.userId)) {
          return next(new Error('Account suspended'));
        }
        if (require('./accountDeletionService').isDeleted(decoded.id || decoded.userId)) {
          return next(new Error('Account deleted'));
        }
        socket.userId = Number(decoded.id || decoded.userId);
        socket.user = decoded;
        require('./activityTrackingService').noteActive(socket.userId); // counts quiz play as activity; never throws

        next();
      } catch (error) {
        console.error('[WebSocket] Authentication error:', error.message);
        next(new Error('Invalid token'));
      }
    });

    // Connection handler
    this.io.on('connection', (socket) => {
      // Every open tab or device of a person sits in their own room, so a message
      // can reach whichever one is still alive (see liveSocketOf / sendOrQueue).
      socket.join(this.userRoom(socket.userId));
      this.handleConnection(socket);
    });

    // Start heartbeat monitor
    this.startHeartbeatMonitor();

    console.log('✅ WebSocket Manager initialized');
  }

  /**
   * Handle new socket connection
   */
  handleConnection(socket) {
    const userId = socket.userId;
    console.log(`[WebSocket] User ${userId} connected (${socket.id})`);

    // Check if user is reconnecting
    if (this.disconnectedUsers.has(userId)) {
      this.handleReconnection(socket, userId);
      return;
    }

    // Store connection
    this.connectedUsers.set(userId, {
      socketId: socket.id,
      lastHeartbeat: Date.now()
    });
    this.userSockets.set(socket.id, userId);

    // Mark user as active in Redis — but only if they've actually completed
    // quiz registration. See markUserActiveIfRegistered.
    this.markUserActiveIfRegistered(userId);

    // Flush any "your friend joined via your invite" notifications that
    // couldn't be delivered live because this user was offline at claim time.
    require('./quizInviteService').notifyPendingInviteClaims(userId).catch(err => {
      console.error(`[WebSocket] Error flushing pending invite claims for user ${userId}:`, err.message);
    });

    // Notify all clients that player list changed
    setTimeout(() => this.broadcastPlayersUpdated(), 200);

    // Send authentication confirmation
    socket.emit('authenticated', {
      userId,
      socketId: socket.id,
      timestamp: Date.now()
    });

    // Flush any queued events (e.g. challenge_accepted that was missed)
    this.flushPendingEvents(userId, socket);
    this.registerMatchEvents(socket);
    this.registerTournamentEvents(socket);
    this.registerHeartbeatEvents(socket);
    this.registerActiveUserEvents(socket);
    this.registerChatEvents(socket);

    // Check for active matches in DB to handle full page reloads/new sessions
    this.resyncActiveMatch(socket, userId);

    // Handle disconnection
    socket.on('disconnect', () => {
      this.handleDisconnection(socket);
    });
  }

  /**
   * Handle user reconnection
   */
  handleReconnection(socket, userId) {
    console.log(`[WebSocket] User ${userId} reconnecting (${socket.id})`);

    const disconnectInfo = this.disconnectedUsers.get(userId);
    
    // Clear reconnection timer
    if (this.reconnectionTimers.has(userId)) {
      clearTimeout(this.reconnectionTimers.get(userId));
      this.reconnectionTimers.delete(userId);
    }

    // Remove from disconnected users
    this.disconnectedUsers.delete(userId);

    // Restore connection
    this.connectedUsers.set(userId, {
      socketId: socket.id,
      lastHeartbeat: Date.now()
    });
    this.userSockets.set(socket.id, userId);

    // Mark user as active in Redis — but only if they've actually completed
    // quiz registration. See markUserActiveIfRegistered.
    this.markUserActiveIfRegistered(userId);

    // Flush any invite-claim notifications missed while briefly disconnected
    require('./quizInviteService').notifyPendingInviteClaims(userId).catch(err => {
      console.error(`[WebSocket] Error flushing pending invite claims for user ${userId}:`, err.message);
    });

    // Send reconnection confirmation
    socket.emit('reconnected', {
      userId,
      socketId: socket.id,
      timestamp: Date.now(),
      matchId: disconnectInfo?.matchId,
      tournamentId: disconnectInfo?.tournamentId
    });

    // Flush any queued events (e.g. challenge_accepted that was missed)
    this.flushPendingEvents(userId, socket);

    // Rejoin rooms if applicable
    if (disconnectInfo?.matchId) {
      socket.join(`match:${disconnectInfo.matchId}`);
      
      if (!this.matchRooms.has(disconnectInfo.matchId)) {
        this.matchRooms.set(disconnectInfo.matchId, new Set());
      }
      this.matchRooms.get(disconnectInfo.matchId).add(socket.id);

      // Notify about reconnection
      socket.emit('match_state_restored', {
        matchId: disconnectInfo.matchId,
        message: 'You have been reconnected to the match'
      });
    }

    if (disconnectInfo?.tournamentId) {
      socket.join(`tournament:${disconnectInfo.tournamentId}`);
      
      if (!this.tournamentRooms.has(disconnectInfo.tournamentId)) {
        this.tournamentRooms.set(disconnectInfo.tournamentId, new Set());
      }
      this.tournamentRooms.get(disconnectInfo.tournamentId).add(socket.id);

      // Notify about reconnection
      socket.emit('tournament_state_restored', {
        tournamentId: disconnectInfo.tournamentId,
        message: 'You have been reconnected to the tournament'
      });
    }

    // Register event handlers
    this.registerMatchEvents(socket);
    this.registerTournamentEvents(socket);
    this.registerHeartbeatEvents(socket);
    this.registerActiveUserEvents(socket);
    this.registerChatEvents(socket);

    // Handle disconnection
    socket.on('disconnect', () => {
      this.handleDisconnection(socket);
    });

    console.log(`[WebSocket] User ${userId} successfully reconnected`);
  }

  /**
   * Register match-related events
   */
  registerMatchEvents(socket) {
    const userId = socket.userId;

    // Join match room
    socket.on('join_match', async (data) => {
      try {
        const { matchId } = data;

        // Verify user is participant
        const match = await lobbyService.getMatch(matchId);
        const isParticipant = match.participants.some(p => p.userId === userId);

        if (!isParticipant) {
          socket.emit('error', {
            code: 'FORBIDDEN',
            message: 'You are not a participant in this match'
          });
          return;
        }

        // Join room
        socket.join(`match:${matchId}`);
        
        if (!this.matchRooms.has(matchId)) {
          this.matchRooms.set(matchId, new Set());
        }
        this.matchRooms.get(matchId).add(socket.id);
        this.cancelCountdownFor(userId, 'matchId', matchId);

        socket.emit('match_joined', {
          matchId,
          timestamp: Date.now()
        });

        console.log(`[WebSocket] User ${userId} joined match ${matchId}`);
      } catch (error) {
        console.error('[WebSocket] Join match error:', error);
        socket.emit('error', {
          code: 'JOIN_MATCH_ERROR',
          message: error.message
        });
      }
    });

    // Submit answer
    socket.on('submit_answer', async (data) => {
      try {
        const { matchId, questionId } = data;

        // Normalize field names — frontend sends 'answer', backend uses 'answerId'
        const answerId = data.answerId || data.answer;

        // Normalize timestamp — frontend sends 'timeInSeconds', backend uses 'clientTimestamp' (ms)
        const clientTimestamp = data.clientTimestamp ||
          Math.floor(data.timeInSeconds !== undefined ? Date.now() - (data.timeInSeconds * 1000) : Date.now());

        // Rate limiting check
        const limitRes = await quizRateLimiter.checkLimit(`quiz:ratelimit:answer:${userId}`, 30, 10);
        console.log(`[QuizWS] Answer Submission - User: ${userId}, Allowed: ${limitRes.allowed}`);
        if (!limitRes.allowed) {
          require('../modules/quizBots/services/refusals').noteRefused('Too many answer submissions. Please slow down.');
          socket.emit('error', {
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many answer submissions. Please slow down.',
            retryAfter: limitRes.retryAfter
          });
          return;
        }

        // Submit answer via service
        const result = await lobbyService.submitAnswer(
          matchId,
          userId,
          questionId,
          answerId,
          clientTimestamp,
          { answerSeconds: data.answerSeconds }
        );

        // Confirm to sender with full result
        socket.emit('answer_recorded', {
          questionId,
          success: result.success,
          correct: result.correct,
          correctAnswer: result.correctAnswer,
          pointsEarned: result.pointsEarned,
          responseTime: result.responseTime,
          answerSeconds: result.answerSeconds,
          // What the other player picked, when they answered first.
          ...(result.opponentAnswer ? { opponentAnswer: result.opponentAnswer } : {})
        });

        console.log(`[WebSocket] User ${userId} answered question ${questionId} in match ${matchId}`);
      } catch (error) {
        console.error('[WebSocket] Submit answer error:', error);
        // Counted for the staff health view (admin: Quiz > AI players).
        require('../modules/quizBots/services/refusals').noteRefused(error.message);
        socket.emit('error', {
          code: 'SUBMIT_ANSWER_ERROR',
          message: error.message,
          // So the app knows which answer to ask the player for again.
          questionId: data?.questionId
        });
      }
    });

    // Leave match room
    socket.on('leave_match', (data) => {
      const { matchId } = data;
      socket.leave(`match:${matchId}`);
      
      if (this.matchRooms.has(matchId)) {
        this.matchRooms.get(matchId).delete(socket.id);
      }

      console.log(`[WebSocket] User ${userId} left match ${matchId}`);
    });
  }

  /**
   * Register tournament-related events
   */
  registerTournamentEvents(socket) {
    const userId = socket.userId;

    // Join tournament room
    socket.on('join_tournament', async (data) => {
      try {
        const { tournamentId } = data;

        // Join room
        socket.join(`tournament:${tournamentId}`);
        
        if (!this.tournamentRooms.has(tournamentId)) {
          this.tournamentRooms.set(tournamentId, new Set());
        }
        this.tournamentRooms.get(tournamentId).add(socket.id);
        this.cancelCountdownFor(userId, 'tournamentId', tournamentId);

        socket.emit('tournament_joined', {
          tournamentId,
          timestamp: Date.now()
        });

        console.log(`[WebSocket] User ${userId} joined tournament ${tournamentId}`);
      } catch (error) {
        console.error('[WebSocket] Join tournament error:', error);
        socket.emit('error', {
          code: 'JOIN_TOURNAMENT_ERROR',
          message: error.message
        });
      }
    });

    // Submit tournament answer
    socket.on('submit_tournament_answer', async (data) => {
      try {
        const { tournamentId, roundNumber, questionId, answerId, clientTimestamp } = data;

        // Rate limiting check
        const limitRes = await quizRateLimiter.checkLimit(`quiz:ratelimit:answer:${userId}`, 30, 10);
        console.log(`[QuizWS] Tournament Answer - User: ${userId}, Allowed: ${limitRes.allowed}`);
        if (!limitRes.allowed) {
          socket.emit('error', {
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many answer submissions. Please slow down.',
            retryAfter: limitRes.retryAfter
          });
          return;
        }

        // Knockout format has no shared-question round to answer against —
        // those answers go through the normal 'submit_answer' match event
        // instead, since each knockout pairing is a real QuizMatch.
        const tournamentService = require('./tournamentService');
        const result = await tournamentService.submitAnswer(
          tournamentId,
          roundNumber,
          userId,
          questionId,
          answerId,
          clientTimestamp || Date.now(),
          { answerSeconds: data.answerSeconds }
        );

        socket.emit('tournament_answer_recorded', {
          questionId,
          success: true,
          correct: result.correct,
          correctAnswer: result.correctAnswer,
          pointsEarned: result.pointsEarned,
          responseTime: result.responseTime
        });

        console.log(`[WebSocket] User ${userId} answered tournament question ${questionId} (correct: ${result.correct})`);
      } catch (error) {
        console.error('[WebSocket] Submit tournament answer error:', error);
        require('../modules/quizBots/services/refusals').noteRefused(error.message);
        socket.emit('error', {
          code: 'SUBMIT_TOURNAMENT_ANSWER_ERROR',
          message: error.message
        });
      }
    });

    // Leave tournament room
    socket.on('leave_tournament', (data) => {
      const { tournamentId } = data;
      socket.leave(`tournament:${tournamentId}`);
      
      if (this.tournamentRooms.has(tournamentId)) {
        this.tournamentRooms.get(tournamentId).delete(socket.id);
      }

      console.log(`[WebSocket] User ${userId} left tournament ${tournamentId}`);
    });
  }

  /**
   * Register heartbeat events
   */
  registerHeartbeatEvents(socket) {
    const userId = socket.userId;

    socket.on('heartbeat', (data) => {
      const serverTime = Date.now();
      const clientTime = data.timestamp;
      const latency = serverTime - clientTime;

      // Update last heartbeat. If the socket on record is gone, this live one
      // takes its place, so the person stays reachable while they show online.
      const known = this.connectedUsers.get(userId);
      if (known && this.io.sockets.sockets.get(known.socketId)) {
        known.lastHeartbeat = serverTime;
      } else {
        this.connectedUsers.set(userId, { socketId: socket.id, lastHeartbeat: serverTime });
        this.userSockets.set(socket.id, userId);
      }

      // Mark user as active in Redis
      activeUserTracker.markUserActive(userId).catch(err => {
        console.error(`[WebSocket] Error marking user ${userId} active:`, err.message);
      });

      // Send acknowledgment
      socket.emit('heartbeat_ack', {
        serverTime,
        latency
      });

      // Warn if high latency
      if (latency > 500) {
        socket.emit('connection_warning', {
          latency,
          message: 'High latency detected. Your connection may be unstable.'
        });
      }
    });
  }

  /**
   * Register active user tracking events
   */
  registerActiveUserEvents(socket) {
    const userId = socket.userId;

    // The challenged player's screen is showing the challenge: tell the challenger,
    // so their waiting screen can say so. Checked against the database first.
    socket.on('challenge_seen', async (data) => {
      try {
        const challengerId = await lobbyService.markChallengeSeen(data?.challengeId, userId);
        if (challengerId) this.sendOrQueue(challengerId, 'challenge_seen', { challengeId: data.challengeId });
      } catch (error) {
        console.error(`[WebSocket] challenge_seen from ${userId} failed:`, error.message);
      }
    });

    // Quick reactions during a 1v1 game: fixed words only, checked and rate
    // limited in modules/quizClimb/reactions.js (never throws, never touches the game).
    socket.on('quiz_react', (data) => {
      try { require('../modules/quizClimb/reactions').send(this, userId, data); } catch (error) { console.error('[WebSocket] quiz_react failed:', error.message); }
    });

    // User activity ping (when user interacts with quiz screen)
    socket.on('user_activity', async () => {
      try {
        await activeUserTracker.markUserActive(userId);
      } catch (error) {
        console.error(`[WebSocket] Error handling user activity for ${userId}:`, error.message);
      }
    });

    // Request active user count
    socket.on('get_active_users', async () => {
      try {
        const count = await activeUserTracker.getActiveUserCount();
        socket.emit('active_users_update', {
          count,
          timestamp: Date.now()
        });
      } catch (error) {
        console.error('[WebSocket] Error getting active users:', error.message);
        socket.emit('error', {
          code: 'ACTIVE_USERS_ERROR',
          message: 'Failed to get active user count'
        });
      }
    });

    // Request online players list (for Players screen)
    socket.on('get_online_players', async (data) => {
      try {
        const page = parseInt(data?.page) || 1;
        const limit = parseInt(data?.limit) || 12;
        const players = await this.getOnlinePlayers(userId, page, limit);
        socket.emit('online_players', players);
      } catch (error) {
        console.error('[WebSocket] Error getting online players:', error.message);
        socket.emit('error', {
          code: 'ONLINE_PLAYERS_ERROR',
          message: 'Failed to get online players'
        });
      }
    });
  }

  /**
   * Register 1:1 chat events. Delivery is direct sendOrQueue() to the
   * recipient's userId, never a room — a conversation only ever has two
   * participants, so there's nothing a room buys here that userId-keyed
   * delivery doesn't already give for free, and it avoids needing a
   * "rejoin N conversation rooms" step on reconnect.
   */
  registerChatEvents(socket) {
    const userId = socket.userId;

    socket.on('send_chat_message', async (data) => {
      try {
        const { conversationId, body } = data || {};

        const quizInputSanitizer = require('../middleware/quizInputSanitizer');
        const validation = quizInputSanitizer.validateChatMessageInput({ body });
        if (!validation.valid) {
          socket.emit('error', {
            code: 'INVALID_CHAT_MESSAGE',
            message: validation.errors.join(', ')
          });
          return;
        }

        const limitRes = await quizRateLimiter.checkLimit(`quiz:ratelimit:chat:${userId}`, 30, 60);
        if (!limitRes.allowed) {
          socket.emit('error', {
            code: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many messages sent. Please slow down.',
            retryAfter: limitRes.retryAfter
          });
          return;
        }

        // Strips markup rather than entity-encoding punctuation — sanitizeString
        // would turn "it's" into "it&#x27;s" in the stored message.
        const sanitizedBody = quizInputSanitizer.sanitizeChatMessage(body);
        const chatService = require('./chatService');
        const message = await chatService.sendMessage(conversationId, userId, sanitizedBody);

        // Ack to the sender
        socket.emit('chat_message_sent', {
          conversationId,
          messageId: message.id,
          createdAt: message.createdAt
        });

        // Push to the recipient — durable persistence already happened
        // above, this is purely a "wake up" notification if they're online.
        this.sendOrQueue(message.recipientId, 'chat_message', {
          conversationId,
          message: {
            id: message.id,
            senderId: userId,
            body: sanitizedBody,
            createdAt: message.createdAt
          }
        });

        // Lightweight badge nudge, separate from the full message payload
        this.sendOrQueue(message.recipientId, 'chat_unread_update', {
          conversationId,
          delta: 1
        });
      } catch (error) {
        console.error('[WebSocket] Send chat message error:', error);
        socket.emit('error', {
          code: 'SEND_CHAT_MESSAGE_ERROR',
          message: error.message
        });
      }
    });
  }

  /**
   * Fetch paginated online players enriched with quiz stats
   * Excludes the requesting user
   * @param {number} requestingUserId - The user making the request (excluded from results)
   * @param {number} page
   * @param {number} limit
   */
  async getOnlinePlayers(requestingUserId, page = 1, limit = 12) {
    const UserQuizStats = require('../models/UserQuizStats');
    const quizWalletService = require('./quizWalletService');
    const { Op } = require('sequelize');

    const allActiveIds = await activeUserTracker.getActiveUserIds();

    // Exclude the requesting user
    const otherIds = allActiveIds.filter(id => id !== requestingUserId);
    const total = otherIds.length;

    // Paginate the IDs
    const offset = (page - 1) * limit;
    const pageIds = otherIds.slice(offset, offset + limit);

    if (pageIds.length === 0) {
      return { players: [], total, page, totalPages: Math.ceil(total / limit) };
    }

    // Fetch quiz stats + nickname + avatar for these users
    const stats = await UserQuizStats.findAll({
      where: { userId: { [Op.in]: pageIds } },
      attributes: ['userId', 'nickname', 'avatarUrl', 'lobbyStats']
    });

    const statsMap = {};
    stats.forEach(s => { statsMap[s.userId] = s; });

    // Fetch balances for all players in parallel
    const balances = await Promise.all(
      pageIds.map(id => quizWalletService.getBalance(id).catch(() => 0))
    );

    const players = pageIds.map((id, index) => {
      const s = statsMap[id];
      const lobbyStats = s?.lobbyStats || {};
      return {
        userId: id,
        nickname: s?.nickname || `Player_${id}`,
        avatarUrl: s?.avatarUrl || null,
        chutaBalance: balances[index] || 0,
        wins: lobbyStats.wins || 0,
        losses: lobbyStats.losses || 0,
        winRate: lobbyStats.winRate || 0,
        totalWinnings: lobbyStats.totalWinnings || 0,
        isOnline: true
      };
    });

    return { players, total, page, totalPages: Math.ceil(total / limit) };
  }

  /**
   * Get paginated list of players who are online AND not in an active/pending match.
   * These are the only players that can receive a challenge invite.
   * @param {number} requestingUserId - Excluded from results
   * @param {number} page
   * @param {number} limit
   */
  async getAvailablePlayers(requestingUserId, page = 1, limit = 12) {
    const UserQuizStats = require('../models/UserQuizStats');
    const QuizMatch = require('../models/QuizMatch');
    const quizWalletService = require('./quizWalletService');
    const { Op } = require('sequelize');

    // Step 1: All online users except requesting user
    const allActiveIds = await activeUserTracker.getActiveUserIds();
    const onlineIds = allActiveIds.filter(id => id !== requestingUserId);

    if (onlineIds.length === 0) {
      return { players: [], total: 0, page, totalPages: 0 };
    }

    // Step 2: Find users who are currently in an active or pending match
    const busyMatches = await QuizMatch.findAll({
      where: {
        status: { [Op.in]: ['active', 'pending'] },
        challengerId: { [Op.in]: onlineIds }
      },
      attributes: ['challengerId', 'opponentId', 'participants']
    });

    const busyUserIds = new Set();
    busyMatches.forEach(m => {
      if (m.challengerId) busyUserIds.add(Number(m.challengerId));
      if (m.opponentId) busyUserIds.add(Number(m.opponentId));
      const parts = Array.isArray(m.participants) ? m.participants : [];
      parts.forEach(p => { if (p.userId) busyUserIds.add(Number(p.userId)); });
    });

    // Step 3: Available = online and not busy
    const availableIds = onlineIds.filter(id => !busyUserIds.has(Number(id)));
    const total = availableIds.length;

    // Step 4: Paginate
    const offset = (page - 1) * limit;
    const pageIds = availableIds.slice(offset, offset + limit);

    if (pageIds.length === 0) {
      return { players: [], total, page, totalPages: Math.ceil(total / limit) };
    }

    // Step 5: Enrich with stats
    const stats = await UserQuizStats.findAll({
      where: { userId: { [Op.in]: pageIds } },
      attributes: ['userId', 'nickname', 'avatarUrl', 'lobbyStats']
    });
    const statsMap = {};
    stats.forEach(s => { statsMap[s.userId] = s; });

    const balances = await Promise.all(
      pageIds.map(id => quizWalletService.getBalance(id).catch(() => 0))
    );

    const players = pageIds.map((id, index) => {
      const s = statsMap[id];
      const lobbyStats = s?.lobbyStats || {};
      return {
        userId: id,
        nickname: s?.nickname || `Player_${id}`,
        avatarUrl: s?.avatarUrl || null,
        chutaBalance: balances[index] || 0,
        wins: lobbyStats.wins || 0,
        losses: lobbyStats.losses || 0,
        winRate: lobbyStats.winRate || 0,
        totalWinnings: lobbyStats.totalWinnings || 0,
        isOnline: true,
        isAvailable: true
      };
    });

    return { players, total, page, totalPages: Math.ceil(total / limit) };
  }

  /**
   * Handle socket disconnection
   */
  handleDisconnection(socket) {
    const userId = socket.userId;
    console.log(`[WebSocket] User ${userId} disconnected (${socket.id})`);

    // Check if user is in an active match or tournament
    let matchId = null;
    let tournamentId = null;

    // Find match room
    for (const [mId, sockets] of this.matchRooms.entries()) {
      if (sockets.has(socket.id)) {
        matchId = mId;
        break;
      }
    }

    // Find tournament room
    for (const [tId, sockets] of this.tournamentRooms.entries()) {
      if (sockets.has(socket.id)) {
        tournamentId = tId;
        break;
      }
    }

    // Another tab or device of theirs still in the same game means they haven't
    // left: closing a spare tab must never start the forfeit countdown.
    // Still playing the match in another tab also means still in its tournament.
    if (matchId && this.othersInRoom(this.matchRooms, matchId, socket)) { matchId = null; tournamentId = null; }
    if (tournamentId && this.othersInRoom(this.tournamentRooms, tournamentId, socket)) tournamentId = null;

    // If user is in active match/tournament, start reconnection grace period.
    // Tournament participants get the longer window (see constructor comment)
    // regardless of whether they're also mid-knockout-match, since the
    // tournament stakes are what matters for how lenient to be.
    if (matchId || tournamentId) {
      const gracePeriodMs = tournamentId ? this.TOURNAMENT_RECONNECTION_GRACE_PERIOD : this.RECONNECTION_GRACE_PERIOD;
      console.log(`[WebSocket] User ${userId} disconnected from active game. Starting ${gracePeriodMs / 1000}s grace period...`);

      // Store disconnection info
      this.disconnectedUsers.set(userId, {
        disconnectedAt: Date.now(),
        matchId,
        tournamentId,
        socketId: socket.id
      });

      // Set reconnection timer
      const timerId = setTimeout(() => {
        this.handleReconnectionTimeout(userId, matchId, tournamentId);
      }, gracePeriodMs);

      this.reconnectionTimers.set(userId, timerId);

      // Notify other participants
      if (matchId) {
        this.io.to(`match:${matchId}`).emit('opponent_disconnected', {
          userId,
          reconnectionDeadline: Date.now() + gracePeriodMs
        });
      }

      if (tournamentId) {
        this.io.to(`tournament:${tournamentId}`).emit('participant_disconnected', {
          userId,
          reconnectionDeadline: Date.now() + gracePeriodMs
        });
      }
    }

    // Remove from tracking. Another tab or device may still be open: it then
    // becomes the socket on record, and the person stays online and reachable.
    // (Closing an older tab used to erase the person even with a live one left.)
    this.userSockets.delete(socket.id);
    const stillOpen = this.liveSocketOf(userId);
    if (this.connectedUsers.get(userId)?.socketId === socket.id) {
      if (stillOpen) {
        this.connectedUsers.set(userId, { socketId: stillOpen.id, lastHeartbeat: Date.now() });
      } else {
        this.connectedUsers.delete(userId);
      }
    }

    // Mark user as inactive in Redis (only if not in grace period, and only
    // when no other tab or device of theirs is still connected)
    if (!matchId && !tournamentId && !stillOpen) {
      activeUserTracker.markUserInactive(userId).catch(err => {
        console.error(`[WebSocket] Error marking user ${userId} inactive:`, err.message);
      });
      // Notify all clients that player list changed
      setTimeout(() => this.broadcastPlayersUpdated(), 200);
    }

    // Remove from all rooms
    this.matchRooms.forEach((sockets, matchId) => {
      sockets.delete(socket.id);
    });
    this.tournamentRooms.forEach((sockets, tournamentId) => {
      sockets.delete(socket.id);
    });
  }

  /** Whether another live socket of the same person is still in this room. */
  othersInRoom(rooms, key, socket) {
    const ids = rooms.get(key);
    if (!ids) return false;
    for (const id of ids) {
      if (id === socket.id) continue;
      const other = this.io?.sockets?.sockets?.get(id);
      if (other && other.connected !== false && Number(other.userId) === Number(socket.userId)) return true;
    }
    return false;
  }

  /**
   * A tab that stayed open joined the game the person's closed tab was in:
   * they're back, so the forfeit countdown stops. Only when it is for this game.
   */
  cancelCountdownFor(userId, field, id) {
    const info = this.disconnectedUsers.get(userId);
    if (!info || String(info[field]) !== String(id)) return;
    if (this.reconnectionTimers.has(userId)) {
      clearTimeout(this.reconnectionTimers.get(userId));
      this.reconnectionTimers.delete(userId);
    }
    this.disconnectedUsers.delete(userId);
    console.log(`[WebSocket] User ${userId} is back in ${id} from another tab; no forfeit`);
  }

  /**
   * Handle reconnection timeout (forfeit)
   */
  async handleReconnectionTimeout(userId, matchId, tournamentId) {
    console.log(`[WebSocket] User ${userId} failed to reconnect within grace period. Forfeiting...`);

    // Remove from disconnected users
    this.disconnectedUsers.delete(userId);
    this.reconnectionTimers.delete(userId);

    // Mark user as inactive
    activeUserTracker.markUserInactive(userId).catch(err => {
      console.error(`[WebSocket] Error marking user ${userId} inactive:`, err.message);
    });

    // Forfeit match if applicable
    if (matchId) {
      try {
        const lobbyService = require('./lobbyService');
        await lobbyService.forfeitMatch(matchId, userId);

        // Notify other participants
        this.io.to(`match:${matchId}`).emit('opponent_forfeited', {
          userId,
          reason: 'Failed to reconnect',
          timestamp: Date.now()
        });

        console.log(`[WebSocket] User ${userId} forfeited match ${matchId} due to disconnect`);
      } catch (error) {
        console.error(`[WebSocket] Error forfeiting match for user ${userId}:`, error.message);
      }
    }

    // Handle tournament forfeit if applicable. When both matchId and
    // tournamentId are set (a knockout participant), forfeitMatch above has
    // already ended their match and advanced the bracket via
    // onTournamentMatchEnded — this call still runs to mark the
    // QuizTournamentParticipant row eliminated, but is a safe no-op on the
    // match itself (it's no longer 'active' by the time this runs).
    // tournamentService.forfeitTournament emits 'participant_forfeited'
    // itself, so we don't duplicate that here.
    if (tournamentId) {
      try {
        const tournamentService = require('./tournamentService');
        await tournamentService.forfeitTournament(tournamentId, userId);

        console.log(`[WebSocket] User ${userId} forfeited tournament ${tournamentId} due to disconnect`);
      } catch (error) {
        console.error(`[WebSocket] Error forfeiting tournament for user ${userId}:`, error.message);
      }
    }
  }

  /**
   * Start heartbeat monitor
   * Checks for stale connections every 30 seconds
   */
  startHeartbeatMonitor() {
    setInterval(() => {
      const now = Date.now();
      const timeout = 120000; // 2 minutes — generous enough for active gameplay

      this.connectedUsers.forEach((connection, userId) => {
        const timeSinceHeartbeat = now - connection.lastHeartbeat;

        if (timeSinceHeartbeat > timeout) {
          console.log(`[WebSocket] User ${userId} connection timeout`);
          
          // Disconnect stale connection
          const socket = this.io.sockets.sockets.get(connection.socketId);
          if (socket) {
            socket.disconnect(true);
          }
        }
      });
    }, 30000);
  }

  /**
   * Broadcast that the online players list has changed
   * Frontend should re-fetch or update its current page
   */
  broadcastPlayersUpdated() {
    if (!this.io) return;
    activeUserTracker.getActiveUserCount().then(count => {
      this.io.emit('players_updated', {
        onlineCount: count,
        timestamp: Date.now()
      });
    }).catch(() => {});
  }

  /**
   * ── Live Now feed ──────────────────────────────────────────────────────
   *
   * A public, app-wide view of matches currently being played, so the lobby
   * feels alive rather than empty. Everything here is derived from moments
   * the engine already reaches (match start, each answer, match end) — no
   * new polling, no extra DB reads on the hot path.
   *
   * Only ever carries nickname + score + progress. Never question text or
   * answers: viewers may face those same questions later.
   */
  liveMatchStarted({ matchId, matchType, players, tournamentName = null, roundNumber = null }) {
    if (!this.io) return;
    // Two real, identified players or it isn't a match worth showing.
    if (!Array.isArray(players) || players.length !== 2) return;
    if (players.some(p => !p || !p.userId)) return;

    const card = {
      matchId,
      matchType, // 'lobby' | 'tournament'
      tournamentName,
      roundNumber,
      players: players.map(p => ({
        userId: p.userId,
        nickname: p.nickname || `Player_${p.userId}`,
        avatarUrl: p.avatarUrl || null,
        score: 0,
        answered: 0
      })),
      totalQuestions: null,
      startedAt: Date.now(),
      updatedAt: Date.now()
    };

    this.liveMatches.set(matchId, card);
    this.io.emit('live_match_started', card);
  }

  liveMatchProgress(matchId, { userId, score, answersCount, totalQuestions }) {
    if (!this.io) return;
    const card = this.liveMatches.get(matchId);
    if (!card) return; // never started (e.g. server restarted mid-match) — nothing to update

    const player = card.players.find(p => p.userId === userId);
    if (!player) return;

    player.score = score ?? player.score;
    player.answered = answersCount ?? player.answered;
    if (totalQuestions) card.totalQuestions = totalQuestions;
    card.updatedAt = Date.now();

    this.io.emit('live_match_progress', {
      matchId,
      players: card.players,
      totalQuestions: card.totalQuestions
    });
  }

  /**
   * Retire a match from the live feed and record it as a recent result.
   *
   * The finished card already holds both players' final scores, so the result
   * is built from memory — no DB read on the match-end path. A match that was
   * never in the live feed (e.g. started before a restart) produces no result
   * rather than a card with zeroed scores that would misreport the outcome.
   */
  liveMatchEnded(matchId, { winnerId = null } = {}) {
    if (!this.io) return;

    const card = this.liveMatches.get(matchId);
    this.liveMatches.delete(matchId);
    this.io.emit('live_match_ended', { matchId, winnerId });

    if (!card) return;

    // A match nobody actually played (both scores zero, no answers) is not a
    // result worth showing — it's an abandoned or force-resolved match.
    const anyProgress = card.players.some(p => (p.answered || 0) > 0);
    if (!anyProgress) return;

    const result = {
      matchId,
      matchType: card.matchType,
      tournamentName: card.tournamentName,
      roundNumber: card.roundNumber,
      winnerId: winnerId ?? null,
      players: card.players.map(p => ({
        userId: p.userId,
        nickname: p.nickname,
        avatarUrl: p.avatarUrl,
        score: p.score
      })),
      endedAt: Date.now()
    };

    this.recentResults.unshift(result);
    // Hard cap, enforced on every write — the single guard that keeps this
    // from growing without bound on a long-running process.
    if (this.recentResults.length > this.RECENT_RESULTS_MAX) {
      this.recentResults.length = this.RECENT_RESULTS_MAX;
    }

    this.io.emit('live_match_result', result);
  }

  /**
   * Current feed, newest first. Sweeps stale entries on read — a match whose
   * end event never fired (crash, forfeit path that bypassed cleanup) would
   * otherwise sit in the feed forever advertising a game nobody is playing.
   */
  getLiveMatches() {
    const cutoff = Date.now() - this.LIVE_MATCH_STALE_MS;
    for (const [matchId, card] of this.liveMatches) {
      if (card.updatedAt < cutoff) this.liveMatches.delete(matchId);
    }
    return Array.from(this.liveMatches.values()).sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * Recently-finished matches, newest first. Age-filtered on read so an idle
   * process can't keep serving hour-old games as "just finished"; the array is
   * also trimmed here so entries that age out are actually released rather
   * than merely hidden.
   */
  getRecentResults() {
    const cutoff = Date.now() - this.RECENT_RESULTS_MAX_AGE_MS;
    this.recentResults = this.recentResults.filter(r => r.endedAt >= cutoff);
    return this.recentResults;
  }

  /**
   * Broadcast match started event
   */
  broadcastMatchStarted(matchId, data) {
    this.io.to(`match:${matchId}`).emit('match_started', {
      matchId,
      ...data,
      timestamp: Date.now()
    });
  }

  /**
   * Broadcast match ended event
   */
  broadcastMatchEnded(matchId, data) {
    this.io.to(`match:${matchId}`).emit('match_ended', {
      matchId,
      ...data,
      timestamp: Date.now()
    });
  }

  /**
   * Broadcast tournament started event, plus a direct per-user fan-out to
   * `participantUserIds` (queued via sendOrQueue for anyone not currently
   * connected) — joining the tournament room is client-initiated and has no
   * connection to registration, so a room-only emit misses anyone who
   * registered but never opened this tournament's screen before start time.
   */
  broadcastTournamentStarted(tournamentId, data, participantUserIds = []) {
    const payload = { tournamentId, ...data, timestamp: Date.now() };
    this.io.to(`tournament:${tournamentId}`).emit('tournament_started', payload);
    for (const userId of participantUserIds) {
      this.sendOrQueue(userId, 'tournament_started', payload);
    }
  }

  /**
   * Broadcast tournament round ended event
   */
  broadcastRoundEnded(tournamentId, data) {
    this.io.to(`tournament:${tournamentId}`).emit('round_ended', {
      tournamentId,
      ...data,
      timestamp: Date.now()
    });
  }

  /**
   * Broadcast tournament ended event
   */
  broadcastTournamentEnded(tournamentId, data) {
    this.io.to(`tournament:${tournamentId}`).emit('tournament_ended', {
      tournamentId,
      ...data,
      timestamp: Date.now()
    });
  }

  /**
   * Send event to user immediately if connected, or queue it for when they reconnect
   */
  sendOrQueue(userId, event, payload) {
    const normalizedId = Number(userId);
    const serverPlayer = this.serverPlayers.get(normalizedId);
    if (serverPlayer) {
      try {
        serverPlayer(event, payload);
      } catch (error) {
        console.error(`[WebSocket] Server-side player ${normalizedId} failed on '${event}':`, error.message);
      }
      return;
    }
    const socket = this.getUserSocket(normalizedId);
    if (socket && WebSocketManager.ALL_TABS.has(event)) {
      // A challenge must show on whichever tab or device they are looking at.
      this.io.to(this.userRoom(normalizedId)).emit(event, payload);
      console.log(`[WebSocket] Emitted '${event}' to every tab of user ${normalizedId}`);
    } else if (socket) {
      socket.emit(event, payload);
      console.log(`[WebSocket] Emitted '${event}' to user ${normalizedId}`);
    } else {
      if (!this.pendingEvents.has(normalizedId)) {
        this.pendingEvents.set(normalizedId, []);
      }
      this.pendingEvents.get(normalizedId).push({ event, payload, queuedAt: Date.now() });
      console.log(`[WebSocket] Queued '${event}' for user ${normalizedId} (not connected)`);
    }
  }

  flushPendingEvents(userId, socket) {
    const normalizedId = Number(userId);
    const pending = this.pendingEvents.get(normalizedId);
    if (!pending || pending.length === 0) return;

    const now = Date.now();
    const cutoff = now - 5 * 60 * 1000;
    // A held challenge is worthless once it has run out: showing it would only
    // offer something that can no longer be accepted.
    const fresh = pending.filter(e => e.queuedAt > cutoff
      && !(e.payload?.expiresAt && new Date(e.payload.expiresAt).getTime() <= now));

    fresh.forEach(({ event, payload }) => {
      socket.emit(event, payload);
      console.log(`[WebSocket] Flushed queued '${event}' to user ${normalizedId}`);
    });

    this.pendingEvents.delete(normalizedId);
  }

  /**
   * Mark a user active in Redis, but only once they've completed quiz
   * registration (i.e. they have a UserQuizStats row).
   *
   * A valid platform JWT proves identity, not that the user has set up a quiz
   * profile. Marking everyone active put unregistered users into the lobby,
   * where getOnlinePlayers has no nickname to show and falls back to
   * `Player_<id>` — and worse, made them challengeable, so a challenge could be
   * accepted by an account the app can't fully represent.
   *
   * They stay connected either way: the socket still delivers events, so they
   * can register and then appear normally. They're simply not advertised as
   * available to play until they have an identity.
   *
   * Fails closed — if the lookup errors we skip marking them active rather than
   * risk advertising a nameless player.
   */
  markUserActiveIfRegistered(userId) {
    const UserQuizStats = require('../models/UserQuizStats');
    UserQuizStats.findOne({ where: { userId }, attributes: ['userId', 'nickname'] })
      .then(stats => {
        if (!stats || !stats.nickname) {
          console.log(`[WebSocket] User ${userId} has no quiz profile — not marking active`);
          return;
        }
        return activeUserTracker.markUserActive(userId);
      })
      .catch(err => {
        console.error(`[WebSocket] Error marking user ${userId} active:`, err.message);
      });
  }

  /**
   * Get connected user count
   */
  getConnectedUserCount() {
    return this.connectedUsers.size;
  }

  /**
   * Check if user is connected
   */
  isUserConnected(userId) {
    return this.connectedUsers.has(Number(userId));
  }

  /**
   * Get user's socket
   */
  getUserSocket(userId) {
    const connection = this.connectedUsers.get(Number(userId));
    const recorded = connection && this.io?.sockets.sockets.get(connection.socketId);
    // The socket on record can be gone while another tab or device is still open.
    return recorded || this.liveSocketOf(userId);
  }

  /** The room holding every open socket of one person. */
  userRoom(userId) {
    return `user:${Number(userId)}`;
  }

  /** Any socket of this person that is still connected, or null. */
  liveSocketOf(userId) {
    const ids = this.io?.sockets?.adapter?.rooms?.get(this.userRoom(userId));
    if (!ids) return null;
    for (const id of ids) {
      const socket = this.io.sockets.sockets.get(id);
      if (socket?.connected) return socket;
    }
    return null;
  }

  /**
   * Resync active match for a user upon connection
   * Handles cases where memory-based grace period passed but match is still active in DB
   */
  async resyncActiveMatch(socket, userId) {
    try {
      const match = await lobbyService.getActiveMatchForUser(userId);
      if (match && match.matchId) {
        console.log(`[WebSocket] Resyncing active match ${match.matchId} for user ${userId}`);
        
        // Join room
        socket.join(`match:${match.matchId}`);
        if (!this.matchRooms.has(match.matchId)) {
          this.matchRooms.set(match.matchId, new Set());
        }
        this.matchRooms.get(match.matchId).add(socket.id);

        // Notify client with full state needed to resume
        socket.emit('match_state_restored', {
          matchId: match.matchId,
          ...match,
          timestamp: Date.now()
        });
      }
    } catch (err) {
      console.error(`[WebSocket] Error resyncing match for user ${userId}:`, err.message);
    }
  }
}

/** Sent to every open tab of a person, not just one: they are about a choice to make. */
WebSocketManager.ALL_TABS = new Set(['challenge_received', 'challenge_cancelled', 'challenge_seen']);

module.exports = new WebSocketManager();
