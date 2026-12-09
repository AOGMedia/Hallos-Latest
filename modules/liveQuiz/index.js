/**
 * Quiz live classes: a self-contained module. server.js uses exactly two
 * things from it:
 *
 *   router   mounted at /api/live-quiz
 *   ensure   the boot step that creates the module's tables (never throws)
 *
 * Nothing else in Hallos imports from inside this folder. See README.md.
 */
const express = require('express');
require('./settings'); // registers the "Quiz classes" settings group
const { ensureTables } = require('./storage/ensureTables');

const router = express.Router();
router.use('/admin', require('./routes/adminRoutes'));

module.exports = { router, ensure: ensureTables };
