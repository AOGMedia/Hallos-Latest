/**
 * Starts the real backend (server.js) for the integration tests, against the
 * throwaway test database, with every outside service switched off:
 *
 *  - no real email (mail goes to a closed local port and simply fails),
 *  - no payment gateways (placeholder keys; nothing is charged or refunded),
 *  - no object storage, video or chat services,
 *  - no Redis (the server already copes without it).
 *
 * Settings come from .env.example (placeholders only). If a developer has a
 * real .env, every key in it is blanked for the test server, because the
 * server's own dotenv never overrides a value that's already set.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { config, assertSafeDatabase } = require('./config');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const LOG_FILE = path.join(os.tmpdir(), 'hallos-integration-server.log');

const readEnvFile = (file) => {
  const values = {};
  if (!fs.existsSync(file)) return values;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=(.*)$/);
    if (m) values[m[1]] = m[2].trim();
  }
  return values;
};

function serverEnv() {
  const env = { ...readEnvFile(path.join(ROOT, '.env.example')) };
  // Blank anything from a real .env that we don't set ourselves.
  for (const key of Object.keys(readEnvFile(path.join(ROOT, '.env')))) {
    if (!(key in env)) env[key] = '';
  }
  // Never talk to real outside services.
  for (const key of Object.keys(env)) {
    if (/^(BREVO_|STREAM_|R2_|AWS_|S3_|CLOUDINARY_|ZEGO_|SENTRY_|PAYSTACK_|STRIPE_|FLUTTERWAVE_|WHOP_)/.test(key)) env[key] = '';
  }
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ...env,
    NODE_ENV: 'test',
    PORT: String(config.port),
    DB_HOST: config.db.host,
    DB_PORT: String(config.db.port),
    DB_USER: config.db.user,
    DB_PASS: config.db.password,
    DB_NAME: config.db.name,
    JWT_SECRET_KEY: config.jwtSecret,
    SESSION_SECRET: 'integration-session',
    // Mail goes nowhere: a closed local port.
    MAIL_PROVIDER: 'smtp',
    EMAIL_HOST: '127.0.0.1',
    EMAIL_PORT: '1',
    EMAIL_USER: 'tests@hallos.test',
    EMAIL_PASS: 'x',
    EMAIL_FROM_ADDRESS: 'tests@hallos.test',
    EMAIL_CAMPAIGN_WORKER: 'off',
    NOTIFICATIONS_ENABLED: 'false',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '1',
    // Payments go to the local fake gateways (helpers/fakeGateways.js), never to
    // Paystack or Stripe: config/paystack.js and config/stripe.js honour these
    // addresses only when NODE_ENV is "test". The keys are made up.
    PAYSTACK_API_BASE_FOR_TESTS: config.fakeGatewayUrl,
    STRIPE_API_BASE_FOR_TESTS: config.fakeGatewayUrl,
    PAYSTACK_SECRET_KEY: config.keys.paystackLive,
    PAYSTACK_TEST_SECRET_KEY: config.keys.paystackTest,
    PAYSTACK_WEBHOOK_SECRET: config.keys.paystackWebhook,
    STRIPE_SECRET_KEY: config.keys.stripeLive,
    STRIPE_TEST_SECRET_KEY: config.keys.stripeTest,
    STRIPE_WEBHOOK_SECRET: config.keys.stripeWebhookLive,
    STRIPE_TEST_WEBHOOK_SECRET: config.keys.stripeWebhookTest,
    // Whop goes to the same local fake (under /whop). Made-up keys and accounts.
    WHOP_API_BASE_FOR_TESTS: `${config.fakeGatewayUrl}/whop`,
    WHOP_API_KEY: config.keys.whopLive,
    WHOP_ACCOUNT_ID: config.keys.whopAccountLive,
    WHOP_WEBHOOK_SECRET: config.keys.whopWebhookLive,
    WHOP_WEBHOOK_ID: 'hook_live_integration',
    WHOP_SANDBOX_API_KEY: config.keys.whopTest,
    WHOP_SANDBOX_ACCOUNT_ID: config.keys.whopAccountTest,
    WHOP_SANDBOX_WEBHOOK_SECRET: config.keys.whopWebhookTest,
    // A Whop outage test opens the circuit breaker; a short cooldown lets the next tests run.
    WHOP_BREAKER_COOLDOWN_MS_FOR_TESTS: '1500',
    // The quiz room's video calls and events go to the same local fake (made-up keys).
    LIVE_QUIZ_STREAM_BASE_FOR_TESTS: config.fakeGatewayUrl,
    // That fake is down between test files, so events sent then fail for real and
    // can raise the video trouble alert. A short watch window keeps that from
    // muting the alert for the GetStream test minutes later.
    LIVE_QUIZ_TROUBLE_WINDOW_MS_FOR_TESTS: '60000',
    LIVE_QUIZ_RECORDINGS_FOR_TESTS: 'memory',
    MUX_TOKEN_ID: 'placeholder',
    MUX_TOKEN_SECRET: 'placeholder',
    ADMIN_APP_URL: 'http://localhost:3101',
    CLIENT_URL: 'http://localhost:8080',
    REVALIDATE_SECRET: '',
  };
}

let child = null;

async function startServer({ timeoutMs = 240000 } = {}) {
  assertSafeDatabase();
  const log = fs.createWriteStream(LOG_FILE, { flags: 'w' });
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: serverEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  let exited = null;
  child.on('exit', (code) => (exited = code));

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (exited !== null) throw new Error(`[integration] The server stopped while starting (exit ${exited}). See ${LOG_FILE}`);
    try {
      // server.js opens its port only after every boot step (table setup) has run.
      const res = await fetch(`${config.baseUrl}/api/courses/departments`);
      if (res.status) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`[integration] The server didn't start within ${timeoutMs / 1000}s. See ${LOG_FILE}`);
}

async function stopServer() {
  if (!child) return;
  const done = new Promise((r) => child.once('exit', r));
  child.kill();
  await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]);
  child = null;
}

const serverLog = () => (fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '');

// serverEnv is also used by scripts/local (the local test server).
module.exports = { startServer, stopServer, serverLog, LOG_FILE, serverEnv };
