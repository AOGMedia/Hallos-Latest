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

module.exports = router;
