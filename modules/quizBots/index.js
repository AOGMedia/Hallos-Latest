/**
 * AI players for the 1v1 quiz lobby: a self-contained module (see README.md).
 * The rest of Hallos uses exactly these things from it:
 *
 *   router   mounted at /api/quiz/ai (before /api/quiz)
 *   ensure   the boot step: tables and the AI players' accounts (never throws)
 *   start    plays AI games, called once the server is listening (never throws)
 *
 * Outside this folder, only lobbyService (skips money and stats for a match
 * with an isBot participant) and websocketManager (server-side players) know AI
 * games exist. Both changes do nothing for games between people.
 */
const express = require('express');
require('./settings'); // registers the "AI players" settings group
const storage = require('./storage/ensureTables');

const router = express.Router();
router.use((req, res, next) => {
  if (!storage.isReady()) {
    return res.status(503).json({
      success: false,
      code: 'AI_OFF',
      message: 'AI players are taking a break. Challenge a real player or check back soon.',
    });
  }
  return next();
});
router.use('/', require('./routes/routes'));

let accountsReady = false;

async function ensure() {
  try {
    if (!(await storage.ensureTables())) return;
    const count = await require('./services/accounts').ensureAccounts();
    accountsReady = count > 0;
    console.log(`✅ AI players ready (${count} players; switch them on under Settings → AI players)`);
  } catch (error) {
    console.error('⚠️ AI players setup failed; they stay unavailable, everything else is unaffected:', error.message);
  }
}

function start() {
  if (!accountsReady) return;
  try {
    require('./runtime/runner').start();
  } catch (error) {
    console.error('⚠️ AI player runtime could not start:', error.message);
  }
  try {
    // Prepares answers in the background; does nothing until "Use real AI to answer" is on.
    require('./knowledge/warmer').start();
    const lanes = require('./knowledge/lanes').allLanes();
    const providers = [...new Set(lanes.filter((l) => l.configured).map((l) => l.label))];
    console.log(`✅ AI players: AI services with keys: ${providers.length ? providers.join(', ') : 'none (built-in brain only)'}`);
  } catch (error) {
    console.error('⚠️ AI player background preparation could not start:', error.message);
  }
}

module.exports = { router, ensure, start };
