const express = require('express');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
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
 *   POST /recording  GET+POST /recordings  POST /recordings/:id/public   host (recording the quiz)
 *   POST /hand  /answer                                              contestants
 *   GET /gifts  POST /gifts                                          anyone in the room
 */
const router = express.Router();

/**
 * Per address, before sign-in is checked. The site-wide limit skips the room
 * (see usesOwnRateLimit in ../index.js) because a campus or carrier address can
 * hold a whole class: a phone polling every 3 s without video makes ~300 reads
 * in 15 minutes, so this allows about 130 such phones on one address, and still
 * stops a flood. Each person is held to the per-user limits below as well.
 */
const ROOM_PER_ADDRESS = Number(process.env.LIVE_QUIZ_ROOM_IP_LIMIT) > 0 ? Number(process.env.LIVE_QUIZ_ROOM_IP_LIMIT) : 40_000;
router.use(
  rateLimit({
    windowMs: 15 * 60_000,
    max: ROOM_PER_ADDRESS,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `lq-room-ip-${ipKeyGenerator(req.ip || '127.0.0.1')}`,
    message: { success: false, message: 'Too many requests, please try again later.' },
  })
);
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
router.post('/:id/recording', hostLimit, r.recording);
router.get('/:id/recordings', readLimit, r.recordings);
router.post('/:id/recordings', hostLimit, r.decideRecording);
router.post('/:id/recordings/:recordingId/public', hostLimit, r.shareRecording);

router.post('/:id/hand', handLimit, r.hand);
router.post('/:id/answer', answerLimit, r.answer);

router.get('/:id/gifts', readLimit, r.gifts);
router.post('/:id/gifts', giftLimit, r.sendGift);

module.exports = router;
