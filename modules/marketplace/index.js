/**
 * The marketplace: a self-contained module. The rest of Hallos uses exactly
 * these things from it:
 *
 *   router        mounted at /api/marketplace (the website)
 *   adminRouter   mounted at /api/admin/marketplace, before the other admin routes
 *   ensure        the boot step that creates the module's tables (never throws)
 *   start         the deadline timer, called once the server is listening (never throws)
 *
 * Money only moves between Hallos wallets (the existing wallet helpers), held
 * against an order until the buyer confirms or staff decide. See README.md.
 */
require('./settings'); // registers the "Marketplace" settings group
const { ensureTables } = require('./storage/ensureTables');

const router = require('./routes/marketRoutes');
const adminRouter = require('./routes/adminRoutes');

function start() {
  try {
    require('./services/sweeper').startSweeper();
  } catch (error) {
    console.error('⚠️ Marketplace sweeper could not start:', error.message);
  }
}

module.exports = { router, adminRouter, ensure: ensureTables, start };
