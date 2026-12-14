const express = require('express');
const authMiddleware = require('../../../middleware/authMiddleware');
const requirePermission = require('../../../middleware/requirePermission');
const admin = require('../controllers/adminController');

/**
 * Staff routes, mounted at /api/live-quiz/admin. Every route names its
 * permission (see config/staffPermissions.js); super admins pass all of them.
 * Changes are recorded by the staff action log (middleware/staffActionLogger.js).
 */
const router = express.Router();
const view = requirePermission('livequiz.view');
const manage = requirePermission('livequiz.pool');

router.use(authMiddleware);

router.get('/taxonomy', view, admin.taxonomy);
router.post('/taxonomy/:level', manage, admin.createLevel);
router.put('/taxonomy/:level/:id', manage, admin.renameLevel);
router.delete('/taxonomy/:level/:id', manage, admin.deleteLevel);

router.get('/questions', view, admin.listQuestions);
// Before /questions/:id, so "import" is never read as an id.
router.post('/questions/import/preview', manage, admin.previewImport);
router.post('/questions/import', manage, admin.commitImport);
router.post('/questions', manage, admin.createQuestion);
router.get('/questions/:id', view, admin.getQuestion);
router.put('/questions/:id', manage, admin.updateQuestion);
router.patch('/questions/:id', manage, admin.setQuestionActive);

// Quiz classes hosts send for review.
const review = requirePermission('livequiz.review');
const oversee = requirePermission('livequiz.manage');
router.get('/classes', view, admin.listClasses);
router.get('/classes/:id', view, admin.getClass);
router.post('/classes/:id/approve', review, admin.approveClass);
router.post('/classes/:id/request-changes', review, admin.requestClassChanges);
router.post('/classes/:id/reject', review, admin.rejectClass);
router.post('/classes/:id/cancel', oversee, admin.cancelClass);
// Live now: quizzes in progress, and payouts that didn't go through.
router.get('/live', view, admin.liveNow);
router.post('/classes/:id/end-live', oversee, admin.endLive);
router.post('/classes/:id/cancel-live', oversee, admin.cancelLive);
router.post('/classes/:id/retry-payout', oversee, admin.retryPayout);
// The daily money check, run now (read-only).
router.post('/money-check', oversee, admin.runMoneyCheck);
// A card refund the gateway refused: try it again.
router.post('/payments/:id/retry-refund', oversee, admin.retryRefund);

module.exports = router;
