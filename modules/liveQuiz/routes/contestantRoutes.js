const express = require('express');
const authMiddleware = require('../../../middleware/authMiddleware');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const optionalAuth = require('../optionalAuth');
const c = require('../controllers/contestantController');

/**
 * /api/live-quiz/... for contestants and visitors. Mounted before the host
 * routes; middleware is per route so nothing here touches the host routes.
 *   GET    /public/classes                 upcoming quiz classes (visitors too)
 *   GET    /public/classes/:id             a quiz class page (?team=<join token>)
 *   GET    /public/shows/:id               a repeating show: episodes, season leaderboard
 *   GET    /public/winners                 the top prize winners of the last 7 days
 *   POST   /shows/:id/register-all         join every upcoming episode { currency, teamId | teamToken }
 *   GET    /registrations/mine             what I registered for
 *   POST   /registrations/verify           I'm back from card checkout { reference }
 *   POST   /classes/:id/register           { method, currency, teamId | teamToken }
 *   DELETE /classes/:id/registration       leave a free quiz
 */
const router = express.Router();
// Per signed-in person: enough for real retries, not for hammering the gateways.
const registerLimit = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user?.id != null ? `lq-register-user-${req.user.id}` : `lq-register-${ipKeyGenerator(req.ip || '127.0.0.1')}`),
  message: { success: false, message: 'Too many tries. Wait a minute and try again.' },
});

router.get('/public/classes', optionalAuth, c.list);
router.get('/public/classes/:id', optionalAuth, c.detail);
router.get('/public/shows/:id', optionalAuth, c.show);
router.get('/public/winners', optionalAuth, c.winners);
router.post('/shows/:id/register-all', authMiddleware, registerLimit, c.registerAll);
router.get('/registrations/mine', authMiddleware, c.mine);
router.post('/registrations/verify', authMiddleware, registerLimit, c.verify);
router.post('/classes/:id/register', authMiddleware, registerLimit, c.register);
router.delete('/classes/:id/registration', authMiddleware, c.leave);

module.exports = router;
