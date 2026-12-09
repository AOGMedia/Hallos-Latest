/**
 * Quiz live classes: a self-contained module. server.js uses exactly three
 * things from it:
 *
 *   router   mounted at /api/live-quiz (staff routes under /admin, hosts at the root)
 *   ensure   the boot step that creates the module's tables (never throws)
 *   start    background jobs, called once the server is listening (never throws)
 *
 * Nothing else in Hallos imports from inside this folder. See README.md.
 */
const express = require('express');
require('./settings'); // registers the "Quiz classes" settings group
const { ensureTables } = require('./storage/ensureTables');

const router = express.Router();
router.use('/admin', require('./routes/adminRoutes'));
router.use('/', require('./routes/hostRoutes'));

function start() {
  try {
    require('./services/sweeper').startSweeper();
  } catch (error) {
    console.error('⚠️ Quiz class sweeper could not start:', error.message);
  }
}

module.exports = { router, ensure: ensureTables, start };
