const { handle } = require('../http');
const discovery = require('../services/discovery');
const registrations = require('../services/registrations');

/**
 * Contestants and visitors on the website: find quiz classes, register, pay,
 * see their registrations. Thin on purpose.
 */
exports.list = handle((req) => discovery.list(req.user ?? null, req.query), 'Listing quiz classes');
exports.detail = handle(
  (req) => discovery.detail(req.user ?? null, req.params.id, { team: typeof req.query.team === 'string' ? req.query.team : null }),
  'Reading a quiz class page'
);

exports.register = handle(async (req) => {
  await discovery.assertCanSee(req.user);
  return registrations.register(req.user, req.params.id, req.body);
}, 'Registering for a quiz class');

exports.winners = handle((req) => discovery.winners(req.user ?? null), 'Listing recent quiz winners');
exports.show = handle((req) => discovery.show(req.user ?? null, req.params.id), 'Reading a quiz show page');
exports.registerAll = handle(async (req) => {
  await discovery.assertCanSee(req.user);
  return registrations.registerAll(req.user, req.params.id, req.body);
}, 'Registering for every episode of a show');

exports.verify = handle((req) => registrations.verify(req.user, req.body?.reference), 'Checking a quiz class payment');
exports.leave = handle((req) => registrations.leave(req.user, req.params.id), 'Leaving a quiz class');
exports.mine = handle((req) => registrations.listMine(req.user), 'Listing my quiz class registrations');
