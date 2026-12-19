const express = require('express');
const authMiddleware = require('../../../middleware/authMiddleware');
const requirePermission = require('../../../middleware/requirePermission');
const controller = require('../controllers/controller');

/**
 * Mounted at /api/quiz/ai. Everything needs a signed-in player.
 *
 *   GET  /opponents              the AI players, whether they're on, and this player's hourly limit
 *   POST /matches                { opponent, categoryId } → starts a free game (same shape as a challenge accept)
 *   GET  /matches/:id/summary    both players' answers side by side, once the game is over
 *
 * Staff (quiz.view):
 *   GET  /admin/health           AI services, question bank readiness, win rates per AI player
 *   GET  /admin/to-check         questions where a confident AI picked a different answer from ours
 */
const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(authMiddleware);
router.get('/opponents', controller.opponents);
router.post('/matches', controller.start);
router.get('/matches/:id/summary', (req, res, next) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ success: false, code: 'MATCH_NOT_FOUND', message: 'We couldn’t find that game.' });
  return next();
}, controller.summary);

router.get('/admin/health', requirePermission('quiz.view'), controller.adminHealth);
router.get('/admin/to-check', requirePermission('quiz.view'), controller.adminToCheck);

module.exports = router;
