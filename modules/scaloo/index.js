/**
 * Scaloo connector (the marketing agency's lead and milestone exchange): a self-contained module.
 * The rest of Hallos uses exactly these three things from it:
 *
 *   router   mounted at /v1: POST /v1/leads (they send us a lead) and POST /v1/leads/status
 *            (they ask which milestones a lead has reached). Both speak their encrypted envelope.
 *   ensure   the boot step that creates the two tables (never throws)
 *   start    the milestone job, called once the server is listening (never throws)
 *
 * Needs SCALOO_SECRET_KEY (base64, 32 bytes). Without it the endpoints answer 503 and nothing else is
 * affected. See README.md.
 */
const { ensureTables } = require('./storage');
const routes = require('./routes');

function start() {
  try {
    require('./milestones').start();
  } catch (error) {
    console.error('⚠️ Scaloo connector could not start:', error.message);
  }
}

module.exports = { router: routes, ensure: ensureTables, start };
