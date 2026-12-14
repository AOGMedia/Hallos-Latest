const express = require('express');
const authMiddleware = require('../../../middleware/authMiddleware');
const { requireHostAccess } = require('../access');
const host = require('../controllers/hostController');

/**
 * /api/live-quiz/... for hosts on the website. Everyone signed in can read the
 * config (it says whether they can host); everything else needs host access,
 * which is staff only until "Quiz classes open to everyone" is switched on.
 */
const router = express.Router();
router.use(authMiddleware);

router.get('/config', host.config);
router.use(requireHostAccess);

router.get('/pool', host.browsePool);
router.get('/pool/taxonomy', host.poolTaxonomy);
router.post('/pool/pick', host.pickFromPool);
router.post('/questions/check', host.checkImport);
// A cover or sponsor logo. Answers { url } to put in the quiz; saving the quiz is what uses it.
router.post('/uploads/image', host.receiveImage, host.uploadImage);

router.get('/classes/mine', host.listMine);
router.post('/classes', host.create);
router.get('/classes/:id', host.get);
router.put('/classes/:id', host.save);
router.delete('/classes/:id', host.remove);
router.post('/classes/:id/submit', host.submit);
router.post('/classes/:id/episodes', host.addEpisodes);
router.post('/classes/:id/withdraw', host.withdraw);
router.post('/classes/:id/fund', host.fund);
router.post('/classes/:id/cancel', host.cancel);
router.post('/classes/:id/archive', host.archive);
router.post('/classes/:id/unarchive', host.unarchive);
router.post('/classes/:id/run-again', host.runAgain);
router.get('/classes/:id/registrations', host.contestants);

module.exports = router;
