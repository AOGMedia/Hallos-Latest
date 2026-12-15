const { handle } = require('../http');
const room = require('../room/room');
const game = require('../room/game');
const gifts = require('../room/gifts');

/**
 * The quiz room. Thin on purpose: every check (role, seat, state) is in the
 * room services. `seat` (in the body) is the contestant's current device.
 */
const seatOf = (req) => (typeof req.body?.seat === 'string' ? req.body.seat : null);

exports.join = handle((req) => room.join(req.user, req.params.id), 'Joining a quiz room');
exports.state = handle((req) => room.snapshotFor(req.user, req.params.id), 'Reading a quiz room');
exports.heartbeat = handle((req) => room.heartbeat(req.user, req.params.id), 'Quiz room heartbeat');
exports.goLive = handle((req) => room.goLive(req.user, req.params.id), 'Going live with a quiz');
exports.end = handle((req) => room.end(req.user, req.params.id), 'Ending a quiz');

exports.push = handle((req) => game.push(req.user, req.params.id, { questionId: req.body?.questionId }), 'Pushing a question');
exports.pick = handle((req) => game.pick(req.user, req.params.id, { userId: req.body?.userId }), 'Picking a hand');
exports.skip = handle((req) => game.skip(req.user, req.params.id), 'Skipping a question');
exports.openToAll = handle((req) => game.openToAll(req.user, req.params.id), 'Opening a question to everyone');
exports.pause = handle((req) => game.pause(req.user, req.params.id), 'Pausing a quiz');
exports.resume = handle((req) => game.resume(req.user, req.params.id), 'Resuming a quiz');

exports.hand = handle((req) => game.hand(req.user, req.params.id, { up: req.body?.up !== false }, seatOf(req)), 'Raising a hand');
exports.answer = handle((req) => game.answer(req.user, req.params.id, req.body, seatOf(req)), 'Answering a question');

exports.leaderboard = handle((req) => room.leaderboard(req.user, req.params.id), 'Reading a quiz leaderboard');
exports.results = handle((req) => room.results(req.user, req.params.id), 'Reading quiz results');

exports.cohost = handle((req) => room.setCohost(req.user, req.params.id, { userId: req.body?.userId, on: req.body?.on !== false }), 'Choosing a co-host');
exports.moderate = handle((req) => room.moderate(req.user, req.params.id, req.body), 'Moderating a quiz room');

const recording = require('../room/recording');
exports.recording = handle((req) => recording.control(req.user, req.params.id, req.body ?? {}), 'Recording a quiz');
exports.recordings = handle((req) => recording.list(req.user, req.params.id), 'Reading quiz recordings');
exports.decideRecording = handle((req) => recording.decide(req.user, req.params.id, req.body ?? {}), 'Saving a quiz recording');
exports.shareRecording = handle(
  (req) => recording.setPublic(req.user, req.params.id, req.params.recordingId, req.body?.public === true),
  'Sharing a quiz recording'
);

exports.gifts = handle((req) => gifts.catalogue(req.user, req.params.id), 'Reading quiz gifts');
exports.sendGift = handle((req) => gifts.send(req.user, req.params.id, req.body), 'Sending a quiz gift');
