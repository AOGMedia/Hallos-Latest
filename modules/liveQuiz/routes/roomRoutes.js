const express = require('express');
const rateLimit = require('express-rate-limit');
const authMiddleware = require('../../../middleware/authMiddleware');
const r = require('../controllers/roomController');

/**
 * /api/live-quiz/room/:id/... The quiz room, for everyone signed in who can see
 * the quiz: the host, co-hosts, contestants and viewers. Each action checks the
 * caller's role on the server.
 *
 *   POST /join  GET /state  GET /leaderboard  GET /results          anyone in the room
 *   POST /go-live  POST /end  POST /heartbeat                        host (co-host: end at the last question, heartbeat)
 *   POST /push  /pick  /skip  /open-to-all  /pause  /resume          host and co-hosts
 *   POST /cohosts  /moderate                                         host (moderate: co-hosts too)
 *   POST /hand  /answer                                              contestants
 *   GET /gifts  POST /gifts                                          anyone in the room
 */
const router = express.Router();
router.use(authMiddleware);

const perUser = (name, max) =>
  rateLimit({
    windowMs: 60_000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `lq-${name}-${req.user.id}`,
    message: { success: false, message: 'Slow down a little and try again.' },
  });

const joinLimit = perUser('join', 30);
const hostLimit = perUser('host', 120);
const handLimit = perUser('hand', 40);
const answerLimit = perUser('answer', 30);
const giftLimit = perUser('gift', 40);
const readLimit = perUser('read', 60);

router.post('/:id/join', joinLimit, r.join);
router.get('/:id/state', readLimit, r.state);
router.get('/:id/leaderboard', readLimit, r.leaderboard);
router.get('/:id/results', readLimit, r.results);

router.post('/:id/go-live', hostLimit, r.goLive);
router.post('/:id/end', hostLimit, r.end);
router.post('/:id/heartbeat', hostLimit, r.heartbeat);
router.post('/:id/push', hostLimit, r.push);
router.post('/:id/pick', hostLimit, r.pick);
router.post('/:id/skip', hostLimit, r.skip);
router.post('/:id/open-to-all', hostLimit, r.openToAll);
router.post('/:id/pause', hostLimit, r.pause);
router.post('/:id/resume', hostLimit, r.resume);
router.post('/:id/cohosts', hostLimit, r.cohost);
router.post('/:id/moderate', hostLimit, r.moderate);

router.post('/:id/hand', handLimit, r.hand);
router.post('/:id/answer', answerLimit, r.answer);

router.get('/:id/gifts', readLimit, r.gifts);
router.post('/:id/gifts', giftLimit, r.sendGift);

module.exports = router;
