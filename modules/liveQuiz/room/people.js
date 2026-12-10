const { LiveQuizError } = require('../errors');
const { roleOf, runsGame } = require('../rules/game');
const store = require('../services/store');
const data = require('./data');

/**
 * Who is acting in the room, checked on the server for every request:
 * the episode (locked when asked), their room row, registration and role.
 */
async function actorIn(episodeId, user, { transaction, lock = false } = {}) {
  const row = await store.loadEpisode(episodeId, { transaction, lock });
  const [member, registration] = await Promise.all([
    data.memberOf(row.id, user.id, transaction),
    data.registrationOf(row.id, user.id, transaction),
  ]);
  if (member?.removed) throw new LiveQuizError(403, 'You were removed from this quiz.');
  const role = roleOf({ userId: user.id, hostId: row.host_id, cohost: member?.cohost, registrationStatus: registration?.status });
  return { row, member, registration, role };
}

function assertRunsGame(role) {
  if (!runsGame(role)) throw new LiveQuizError(403, 'Only the host can do that.');
}

/**
 * The newest device plays: a contestant's requests carry the seat their last
 * join gave them. An older device gets this error and switches to watching.
 */
function assertSeat(member, seat) {
  if (member?.seat && seat !== member.seat) {
    throw new LiveQuizError(409, 'You’re playing on another device. This one is watching now.', { details: { code: 'other_device' } });
  }
}

module.exports = { actorIn, assertRunsGame, assertSeat };
