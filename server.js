const dotenv = require("dotenv");
dotenv.config();

// Startup environment guards
if (!process.env.SESSION_SECRET) throw new Error('SESSION_SECRET env variable is required');
if (!process.env.JWT_SECRET_KEY) throw new Error('JWT_SECRET_KEY env variable is required');

const cors = require('cors');
const express = require('express');
const rateLimit = require('express-rate-limit');
const passport = require('passport');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const cron = require('node-cron');
const webhookRoutes = require('./routes/webhookRoutes');
const authRoutes = require('./routes/authRoutes');
const passwordResetRoutes = require('./routes/passwordResetRoutes');
const registrationRoutes = require('./routes/registrationRoutes');
const videoRoutes = require('./routes/videoRoutes');
const liveRoutes = require('./routes/liveRoutes');
const zegoCloudRoutes = require('./routes/zegoCloudRoutes');
const getStreamRoutes = require('./routes/getStreamRoutes');
const getStreamSeriesRoutes = require('./routes/getStreamSeriesRoutes');
const liveSeriesRoutes = require('./routes/liveSeries');
const emailCampaignRoutes = require('./routes/emailCampaignRoutes');
const emailCampaignWorker = require('./services/emailCampaignWorker');
const userRoutes = require('./routes/userRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const walletRoutes = require('./routes/walletRoutes');
const adminRoutes = require('./routes/adminRoutes');
const courseRoutes = require('./routes/courseRoutes');
const profileRoutes = require('./routes/profileRoutes');
const feedbackRoutes = require('./routes/feedbackRoutes');
const ugcRoutes = require('./routes/ugcRoutes');
const referralRoutes = require('./routes/referralRoutes');
const sessionRecordingRoutes = require('./routes/sessionRecordingRoutes');
const quizRoutes = require('./routes/quizRoutes');
const freebieRoutes = require('./routes/freebieRoutes');
const couponRoutes = require('./routes/couponRoutes');
const adminCouponRoutes = require('./routes/adminCouponRoutes');
const communityRoutes = require('./routes/communityRoutes');
const adminCommunityRoutes = require('./routes/adminCommunityRoutes');
const campaignRoutes = require('./routes/campaignRoutes');
const blogRoutes = require('./routes/blogRoutes');
const staffRoutes = require('./routes/staffRoutes');
const rateLimiter = require('./middleware/rateLimiter');
const sequelize = require('./config/db');
const { ensureSupportTables } = require('./utils/ensureSupportTables');
const { ensureLiveIdempotency } = require('./utils/ensureLiveIdempotency');
const { ensureGetStreamSupport } = require('./utils/ensureGetStreamSupport');
const { ensureStaffAccess } = require('./utils/ensureStaffAccess');
const { ensureUserInsights } = require('./utils/ensureUserInsights');
const { ensureEmailTracking } = require('./utils/ensureEmailTracking');
const { ensureAdminFoundations } = require('./utils/ensureAdminFoundations');
const { ensureRefunds } = require('./utils/ensureRefunds');
const { ensureLedgerReferences } = require('./utils/ensureLedgerReferences');
const { ensureGatewayModes } = require('./utils/ensureGatewayModes');
const { ensurePaymentGateways } = require('./utils/ensurePaymentGateways');
const { ensurePlatformSettings } = require('./utils/ensurePlatformSettings');
const { ensureUserActivity } = require('./utils/ensureUserActivity');
const { ensureAnnouncements } = require('./utils/ensureAnnouncements');
const { ensureAccountDeletion } = require('./utils/ensureAccountDeletion');
const { ensureStaffAlerts } = require('./utils/ensureStaffAlerts');
const { ensureFeaturedEvent } = require('./utils/ensureFeaturedEvent');
const { ensureInvestorRelations } = require('./utils/ensureInvestorRelations');
const { ensureStaffLogins } = require('./utils/ensureStaffLogins');
const { ensureSocialLinks } = require('./utils/ensureSocialLinks');
const { ensureRecordingPreferences } = require('./utils/ensureRecordingPreferences');
const { ensureClassFeedback } = require('./utils/ensureClassFeedback');
const { ensureVideoDrafts } = require('./utils/ensureVideoDrafts');
const liveQuiz = require('./modules/liveQuiz');
const scaloo = require('./modules/scaloo');
// Whop payments (modules/whop): registers its fee settings on load.
const whop = require('./modules/whop');
const quizBots = require('./modules/quizBots');
const marketplace = require('./modules/marketplace');
const inbox = require('./modules/inbox');
const quizNotify = require('./modules/quizNotify');
const quizClubs = require('./modules/quizClubs');
const quizClimb = require('./modules/quizClimb');
const staffActionLogger = require('./middleware/staffActionLogger');
const LiveClassCleanupService = require('./services/liveClassCleanupService');
const emailSchedulerService = require('./services/emailSchedulerService');
const websocketManager = require('./services/websocketManager');
const activeUserTracker = require('./services/activeUserTracker');
const leaderboardService = require('./services/leaderboardService');
const quizRateLimiter = require('./middleware/quizRateLimiter');
const suspiciousActivityService = require('./services/suspiciousActivityService');

require('./models/walletIndex');
require('./models/courseIndex');
require('./models/liveSeriesIndex');
require('./models/EmailCampaignRecipient');
require('./models/EmailSuppression');
require('./models/feedbackIndex');
require('./models/ugcIndex');
require('./models/referralIndex');
require('./models/quizIndex');
require('./models/freebieIndex');
require('./models/couponIndex');
require('./models/communityIndex');
require('./models/chatIndex');

const app = express();

// Trust the first proxy (AWS ALB/nginx) so req.ip returns the real client IP
app.set('trust proxy', 1);

const allowedOrigins = [
  'https://www.aahbibi.com',
  'https://aahbibi.com',
  'https://prod-api.aahbibi.com',
  'http://localhost:3000',
  'http://localhost:8080',
  'http://localhost:3001',
  'https://aistudio.google.com',
  'https://www.hallos.net',
  'https://hallos.net',
  'https://quiz.hallos.net',
  'https://www.quiz.hallos.net',
  'https://hallos-frontend.vercel.app',
  'https://hallos-latest.vercel.app',
  ...(process.env.ADMIN_APP_URL ? [process.env.ADMIN_APP_URL.trim().replace(/\/+$/, '')] : [])
];

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("CORS blocked: " + origin), false);
  },
  credentials: true,
  methods: "GET,HEAD,PUT,PATCH,POST,DELETE",
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));

// Health checks (liveness /health, readiness /health/ready): before rate
// limiting and the rest of the middleware, so they stay cheap and instant.
app.use('/health', require('./routes/healthRoutes').createHealthRouter({ sequelize }));

// Use the library's own ipKeyGenerator for proper IPv4/IPv6 handling
const { ipKeyGenerator } = require('express-rate-limit');

// Global rate limit - per real IP
const globalRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' },
  keyGenerator: (req) => {
    const ip = req.ip || req.headers['x-forwarded-for']?.split(',')[0].trim() || '127.0.0.1';
    return ipKeyGenerator(ip);
  },
  // The quiz room has its own per-address and per-person limits (modules/liveQuiz/routes/roomRoutes.js).
  // Phones in a quiz poll it every few seconds when video can't connect, so on a
  // shared campus or carrier address they'd otherwise use up everyone's budget for
  // the rest of the site (sign-in, payments).
  skip: (req) => liveQuiz.usesOwnRateLimit(req.path),
});
app.use(globalRateLimit);

// Auth endpoints - per real IP
const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 2000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many authentication attempts, please try again later.' },
  keyGenerator: (req) => {
    const ip = req.ip || req.headers['x-forwarded-for']?.split(',')[0].trim() || '127.0.0.1';
    return ipKeyGenerator(ip);
  }
});

// Financial endpoints - per real IP
const financialRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 6000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many financial requests, please try again later.' },
  keyGenerator: (req) => {
    const ip = req.ip || req.headers['x-forwarded-for']?.split(',')[0].trim() || '127.0.0.1';
    return ipKeyGenerator(ip);
  }
});

app.use(
  "/api/webhooks", webhookRoutes   
);

app.use(cookieParser());

app.use(express.json({ limit: '10mb' }));
// Logs successful staff changes after the response is sent (see middleware).
app.use(staffActionLogger);
// Buyer checkouts by payment test accounts (or with a gateway in test mode) use test keys.
app.use(require('./middleware/paymentModeContext'));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));


app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false, // don't create sessions for unauthenticated visitors
}));

app.use(passport.initialize());
app.use(passport.session()); 
 
app.use('/auth', authRateLimiter, authRoutes);
app.use('/auth', authRateLimiter, passwordResetRoutes); //  Password reset routes
app.use('/register', rateLimiter);
app.use('/event', registrationRoutes);
app.use('/live', liveRoutes);
app.use('/live', getStreamRoutes);
app.use('/api/live/zegocloud', zegoCloudRoutes);
app.use('/api/live/series', liveSeriesRoutes);
app.use('/api/live/series', getStreamSeriesRoutes);
app.use('/api/email-portal', emailCampaignRoutes);
app.use('/api/users', userRoutes);
app.use('/api/payments', financialRateLimiter, paymentRoutes);
app.use('/api/wallet', financialRateLimiter, walletRoutes);
// Marketplace staff screens: a self-contained module (modules/marketplace/README.md).
// Mounted before /api/admin with its own permission per route and a final 404, so
// these paths never reach the other admin routes.
app.use('/api/admin/marketplace', marketplace.adminRouter);
app.use('/api/admin', adminRoutes);
app.use('/api/courses', courseRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/ugc', ugcRoutes);
app.use('/api/referral', referralRoutes);
app.use('/api/admin/live-series', sessionRecordingRoutes);
// AI players in the 1v1 quiz lobby: a self-contained module (modules/quizBots/README.md).
// Mounted before /api/quiz so that router's catch-all middleware never sees these paths.
app.use('/api/quiz/ai', quizBots.router);
// The quiz app's bell settings (modules/quizNotify). Same reason to mount it first.
app.use('/api/quiz/notifications', quizNotify.router);
// Morgan clubs (modules/quizClubs). Same reason to mount it first.
app.use('/api/quiz/clubs', quizClubs.router);
// Missions, streak, chests and XP (modules/quizClimb). Same reason to mount it first.
app.use('/api/quiz/climb', quizClimb.router);
// Types of game between people (modules/gameTypes). Same reason to mount it first.
app.use('/api/quiz/game-types', require('./modules/gameTypes/routes'));
app.use('/api/quiz', quizRoutes);
app.use('/api/freebies', freebieRoutes);
app.use('/api/coupons', couponRoutes);
app.use('/api/admin/coupons', adminCouponRoutes);
app.use('/api/communities', communityRoutes);
app.use('/api/admin/communities', adminCommunityRoutes);
// The admin's one search box (passes through /api/admin as a delegated path).
app.use('/api/admin/search', require('./routes/adminSearchRoutes'));
app.use('/api/campaigns', campaignRoutes);
app.use('/api/events', require('./routes/eventRoutes'));
app.use('/api/investor-relations', require('./routes/investorRelationsRoutes'));
app.use('/api/site', require('./routes/siteRoutes'));
app.use('/api/blog', blogRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/reports', require('./routes/reportRoutes'));
app.use('/api/announcements', require('./routes/announcementRoutes'));
app.use('/api/account', require('./routes/accountRoutes'));
app.use('/api/staff-alerts', require('./routes/staffAlertRoutes'));
app.use('/api/notifications', require('./routes/notificationRoutes'));
// Feedback after live classes and series sessions (personal signed links).
app.use('/api/class-feedback', require('./routes/classFeedbackRoutes'));
// Quiz live classes: a self-contained module (modules/liveQuiz/README.md).
app.use('/api/live-quiz', liveQuiz.router);
// The marketplace: wallet-paid orders held until the buyer confirms (modules/marketplace/README.md).
app.use('/api/marketplace', marketplace.router);
// The website bell: each person's in-app notifications (modules/inbox/index.js).
app.use('/api/inbox', inbox.router);
// The marketing agency's lead exchange: POST /v1/leads and /v1/leads/status (modules/scaloo/README.md).
app.use('/v1', scaloo.router);
app.use('/uploads', express.static('uploads'));

app.use('/videos', videoRoutes);

// Global error handler - catches any unhandled errors from routes/middleware
// Must be defined after all routes
app.use((err, req, res, next) => {
  console.error('[Global Error Handler]', err.stack || err.message || err);
  
  // Don't leak internal error details in production
  const isDev = process.env.NODE_ENV === 'development';
  
  res.status(err.status || 500).json({
    success: false,
    message: isDev ? err.message : 'An unexpected error occurred',
    ...(isDev && { stack: err.stack })
  });
});

const PORT = process.env.PORT || 8080; 
    
sequelize.sync({ force: false })
  .then(() => ensureSupportTables())
  // Must run before app.listen — the live models declare idempotencyKey,
  // so the column has to exist before the first request touches them.
  .then(() => ensureLiveIdempotency())
  // Same reason: LiveClass declares getstream_call_id. Never throws — on
  // failure it disables GetStream and leaves ZegoCloud untouched.
  .then(() => ensureGetStreamSupport())
  // Never throws: if it can't run, only staff roles are unavailable.
  .then(() => ensureStaffAccess())
  // Same: only the admin's email and wallet tools depend on this.
  .then(() => ensureUserInsights())
  // Same: only campaign open/click tracking depends on this.
  .then(() => ensureEmailTracking())
  // Same: only the staff action log and suspensions depend on this.
  .then(() => ensureAdminFoundations())
  // Same: only staff refunds depend on this.
  .then(() => ensureRefunds())
  // Same: lets Stripe sale credits (66-character references) reach the wallet ledger.
  .then(() => ensureLedgerReferences())
  // Same: without it every payment simply stays live.
  .then(() => ensureGatewayModes())
  // Whop alongside Paystack and Stripe: enums, checkout records, gateway choice (never throws).
  .then(() => ensurePaymentGateways())
  // Same: without it every setting keeps its built-in default.
  .then(() => ensurePlatformSettings())
  // Same: without it active users simply aren't recorded.
  .then(() => ensureUserActivity())
  // Same: without it no banners show.
  .then(() => ensureAnnouncements())
  // Same: without it people can't ask to delete their account (they're told why).
  .then(() => ensureAccountDeletion())
  // Same: without it no staff alert emails are sent.
  .then(() => ensureStaffAlerts())
  // Same: without it the events page shows its built-in content and price.
  .then(() => ensureFeaturedEvent())
  // Same: without it the investor relations page shows its built-in profile.
  .then(() => ensureInvestorRelations())
  // Same: without it staff roles work as before, just without created staff logins.
  .then(() => ensureStaffLogins())
  // Same: without it the site footer keeps its built-in social links.
  .then(() => ensureSocialLinks())
  // Same: without it GetStream recordings use the standard settings, as before.
  .then(() => ensureRecordingPreferences())
  // Same: without it the class feedback form says to try again later.
  .then(() => ensureClassFeedback())
  // Same: without it video uploads use the classic "upload when you publish" flow.
  .then(() => ensureVideoDrafts())
  // Same: without it quiz classes say they're unavailable; nothing else changes.
  .then(() => liveQuiz.ensure())
  // Same: without it the agency lead endpoints fail; nothing else changes.
  .then(() => scaloo.ensure())
  // Same: without it the quiz lobby simply shows no AI players.
  .then(() => quizBots.ensure())
  // Same: without it the bell simply stays empty.
  .then(() => inbox.ensure())
  // Same: without it everyone simply gets the default quiz notification settings.
  .then(() => quizNotify.ensure())
  // Same: without it nobody shows a club; money and games are untouched.
  .then(() => quizClubs.ensure())
  // Same: without it missions and XP stay hidden; games are untouched.
  .then(() => quizClimb.ensure())
  // Same: without it the marketplace says it's unavailable; nothing else changes.
  .then(() => marketplace.ensure())
  .then(() => {
    const server = app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
      
      // Initialize WebSocket Manager
      websocketManager.initialize(server);
      
      // Initialize Active User Tracker
      activeUserTracker.initialize(websocketManager).catch(err => {
        console.error('❌ Failed to initialize Active User Tracker:', err.message);
      });
      
      // Initialize Leaderboard Service with Redis caching
      leaderboardService.initialize().catch(err => {
        console.error('❌ Failed to initialize Leaderboard Service:', err.message);
      });
      
      // Initialize Quiz Rate Limiter
      quizRateLimiter.initialize().catch(err => {
        console.error('❌ Failed to initialize Quiz Rate Limiter:', err.message);
      });
      
      // Initialize Suspicious Activity Service
      suspiciousActivityService.initialize().catch(err => {
        console.error('❌ Failed to initialize Suspicious Activity Service:', err.message);
      });
      
      setupLiveClassCleanup();

      require('./services/mailTransport').logStatus();
      emailCampaignWorker.start();
      setupEmailScheduler();
      setupQuizScheduledTasks();

      // Quiz classes: cancels quizzes that ran out of time (never throws).
      liveQuiz.start();

      // Agency leads: records signup / first content / first payment milestones (never throws).
      scaloo.start();
      whop.start();

      // AI players: plays the AI side of practice games, and picks them up after a restart (never throws).
      quizBots.start();

      // Marketplace: sends overdue orders to staff and reminds buyers (never moves money, never throws).
      marketplace.start();
      // Bell: clears notifications older than 120 days, nightly (never throws).
      inbox.start();
      quizClubs.start();
      // Streak reminders, once a day (never throws).
      quizClimb.start();

      // Emails feedback links to people who joined, a little after each class ends.
      try {
        require('./services/classFeedbackDispatchService').start();
      } catch (err) {
        console.error('❌ Failed to start class feedback emails:', err.message);
      }

      // Removes chat photos of GetStream classes/sessions that have ended.
      try {
        require('./services/liveChatMediaService').startChatMediaSweeper();
      } catch (err) {
        console.error('❌ Failed to start live chat media sweeper:', err.message);
      }
    });
  })
  .catch(err => console.error('DB Connection Failed:', err));

/**
 * Setup email notification scheduler
 */
function setupEmailScheduler() {
  console.log('📧 Starting email notification scheduler...');
  emailSchedulerService.startAll();
  
  const status = emailSchedulerService.getStatus();
  console.log(`✅ Email scheduler started:`, status);
}

/**     
 * Setup automated live class cleanup cron jobs
 */
function setupLiveClassCleanup() {
  const cleanupService = new LiveClassCleanupService();
  
  // 🕐 Every hour: Auto-end stale live classes AND sessions
  cron.schedule('0 * * * *', async () => {
    try {
      console.log('🧹 [Cron] Running hourly live class cleanup...');
      
      // Clean up one-time classes
      const classResult = await cleanupService.autoEndStaleLiveClasses();
      if (classResult.endedCount > 0) {
        console.log(`✅ [Cron] Auto-ended ${classResult.endedCount} stale live classes`);
      }
      
      // Clean up series sessions
      const sessionResult = await cleanupService.autoEndStaleSessions();
      if (sessionResult.endedCount > 0) {
        console.log(`✅ [Cron] Auto-ended ${sessionResult.endedCount} stale live sessions`);
      }
      
      if (classResult.errors.length > 0 || sessionResult.errors.length > 0) {
        console.error(`⚠️ [Cron] ${classResult.errors.length + sessionResult.errors.length} cleanup errors occurred`);
      }
    } catch (error) {
      console.error('❌ [Cron] Hourly cleanup failed:', error.message);
    }
  });
  
  // 🗓️ Every Sunday at 2 AM: Archive old ended classes
  cron.schedule('0 2 * * 0', async () => {
    try {
      console.log('🗄️ [Cron] Running weekly archive cleanup...');
      const result = await cleanupService.archiveOldEndedClasses();
      
      if (result.archivedCount > 0) {
        console.log(`📦 [Cron] Archived ${result.archivedCount} old classes`);
      }
    } catch (error) {
      console.error('❌ [Cron] Weekly archive failed:', error.message);
    }
  });
  
  console.log('⏰ Live class cleanup cron jobs scheduled:');
  console.log('   - Hourly: Auto-end stale live classes and sessions');
  console.log('   - Weekly: Archive old ended classes');
}

/**
 * Setup quiz platform scheduled tasks
 */
function setupQuizScheduledTasks() {
  const QuizMatch = require('./models/QuizMatch');
  const leaderboardService = require('./services/leaderboardService');
  
  console.log('🎮 Starting quiz platform scheduled tasks...');
  
  // 🕐 Every 5 minutes: Refresh leaderboard cache
  cron.schedule('*/5 * * * *', async () => {
    try {
      console.log('🔄 [Cron] Refreshing leaderboard cache...');
      await leaderboardService.invalidateCache('all');
      console.log('✅ [Cron] Leaderboard cache refreshed');
    } catch (error) {
      console.error('❌ [Cron] Leaderboard cache refresh failed:', error.message);
    }
  });
  
  // 🕐 Every minute: Expire old challenges (60s timeout)
  cron.schedule('* * * * *', async () => {
    try {
      console.log('🧹 [Cron] Expiring old challenges...');
      
      const lobbyService = require('./services/lobbyService');
      const expiredChallenges = await QuizMatch.findAll({
        where: {
          status: 'pending',
          expiresAt: {
            [require('sequelize').Op.lt]: new Date()
          }
        }
      });
      
      let expiredCount = 0;
      for (const challenge of expiredChallenges) {
        try {
          await lobbyService.expireChallenge(challenge.id);
          expiredCount++;
        } catch (error) {
          console.error(`❌ [Cron] Failed to expire challenge ${challenge.id}:`, error.message);
        }
      }
      
      if (expiredCount > 0) {
        console.log(`✅ [Cron] Expired ${expiredCount} old challenges`);
      }
    } catch (error) {
      console.error('❌ [Cron] Challenge expiration failed:', error.message);
    }
  });
  
  // 🕐 Every 2 minutes: close 1v1 games left "active" by a restart mid-game
  // (refunds the held wagers), so players aren't blocked from new games.
  cron.schedule('*/2 * * * *', () => {
    require('./services/stuckMatchSweeper').sweepStuckMatches();
  });

  // 🕐 Every minute: Tournament lifecycle sweep (auto-close registration,
  // auto-start due tournaments, auto-refund under-filled ones)
  cron.schedule('* * * * *', async () => {
    try {
      const tournamentService = require('./services/tournamentService');
      await tournamentService.runLifecycleSweep();
    } catch (error) {
      console.error('❌ [Cron] Tournament lifecycle sweep failed:', error.message);
    }
  });

  // 🕐 Every minute: Force-complete tournament rounds where a participant
  // went AFK without disconnecting (no socket-close to trigger forfeit)
  cron.schedule('* * * * *', async () => {
    try {
      const tournamentService = require('./services/tournamentService');
      await tournamentService.sweepStaleRounds();
    } catch (error) {
      console.error('❌ [Cron] Tournament stale-round sweep failed:', error.message);
    }
  });

  // 🕐 Every minute: Auto-forfeit knockout matches with a silent opponent so
  // a no-show can't block the round (and thus the bracket) forever
  cron.schedule('* * * * *', async () => {
    try {
      const tournamentService = require('./services/tournamentService');
      await tournamentService.sweepStaleKnockoutMatches();
    } catch (error) {
      console.error('❌ [Cron] Knockout no-show sweep failed:', error.message);
    }
  });

  // 🕐 Every minute: Retry a tournament stuck in 'in_progress' with no round 1
  // (executeRound threw right after the status flip committed)
  cron.schedule('* * * * *', async () => {
    try {
      const tournamentService = require('./services/tournamentService');
      await tournamentService.sweepStuckTournamentStarts();
    } catch (error) {
      console.error('❌ [Cron] Stuck tournament-start sweep failed:', error.message);
    }
  });

  console.log('⏰ Quiz platform scheduled tasks configured:');
  console.log('   - Every 5 minutes: Refresh leaderboard cache');
  console.log('   - Every minute: Expire old challenges (60s timeout)');
  console.log('   - Every minute: Tournament lifecycle sweep (registration/start/refund)');
  console.log('   - Every minute: Tournament stale-round sweep (AFK timeout)');
  console.log('   - Every minute: Knockout no-show sweep (auto-forfeit silent opponent)');
  console.log('   - Every minute: Stuck tournament-start sweep (retry round-1 setup)');
}
  