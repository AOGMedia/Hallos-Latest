/**
 * Quiz live classes: a self-contained module. The rest of Hallos uses exactly
 * these things from it:
 *
 *   router                mounted at /api/live-quiz (staff under /admin, the quiz room
 *                         under /room, contestants and visitors next, hosts at the root)
 *   ensure                the boot step that creates the module's tables (never throws)
 *   start                 background jobs, called once the server is listening (never throws)
 *   isRegistrationPayment the payment webhooks ask this first, and hand matching
 *   handleGatewayPayment  payments here instead of treating them as content purchases
 *   usesOwnRateLimit      the site-wide per-address limit skips the quiz room, which
 *                         has its own (see routes/roomRoutes.js)
 *
 * Nothing else in Hallos imports from inside this folder. See README.md.
 */
const express = require('express');
require('./settings'); // registers the "Quiz classes" settings group
const { ensureTables } = require('./storage/ensureTables');
const { TYPE } = require('./services/checkout');

const router = express.Router();
router.use('/admin', require('./routes/adminRoutes'));
router.use('/room', require('./routes/roomRoutes'));
router.use('/', require('./routes/contestantRoutes'));
router.use('/', require('./routes/hostRoutes'));

function start() {
  try {
    require('./services/sweeper').startSweeper();
  } catch (error) {
    console.error('⚠️ Quiz class sweeper could not start:', error.message);
  }
  try {
    require('./room/jobs').startRoomSweep();
  } catch (error) {
    console.error('⚠️ Quiz room sweep could not start:', error.message);
  }
}

/** True for a gateway payment object that belongs to a quiz class registration. */
const isRegistrationPayment = (data) => data?.metadata?.type === TYPE;

/**
 * A quiz class registration payment from a (signature-checked) webhook.
 * `gateway`: 'paystack' (charge data) or 'stripe' (checkout session).
 * Throws only on a real failure, so the gateway retries the webhook.
 */
const handleGatewayPayment = (gateway, data) => require('./services/registrations').handleGatewayPayment(gateway, data);

/** True for the quiz room's paths (under /api/live-quiz/room/), which have their own limits. */
const usesOwnRateLimit = (path) => typeof path === 'string' && path.startsWith('/api/live-quiz/room/');

module.exports = { router, ensure: ensureTables, start, isRegistrationPayment, handleGatewayPayment, usesOwnRateLimit };
