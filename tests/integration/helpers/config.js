/**
 * Settings for the integration tests, and the guard that keeps them away from
 * any real database.
 *
 * These tests start the real server (server.js) and create users, roles and
 * staff in its database, so they must only ever run against a throwaway one:
 * the database name must contain "test" and it must be on this machine. In CI
 * (see .github/workflows/ci.yml) the database is created for each run and
 * deleted afterwards.
 *
 * Override with INTEGRATION_DB_HOST / _PORT / _USER / _PASSWORD / _NAME and
 * INTEGRATION_PORT. Nothing here reads .env, so a developer's real settings
 * can't leak in.
 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const config = {
  db: {
    host: process.env.INTEGRATION_DB_HOST || '127.0.0.1',
    port: Number(process.env.INTEGRATION_DB_PORT || 5432),
    user: process.env.INTEGRATION_DB_USER || 'postgres',
    password: process.env.INTEGRATION_DB_PASSWORD || 'postgres',
    name: process.env.INTEGRATION_DB_NAME || 'hallos_test',
  },
  port: Number(process.env.INTEGRATION_PORT || 18080),
  // Signs test tokens; the test server uses the same value. Not a real secret.
  jwtSecret: 'integration-test-secret-not-real',
  // The local fake Paystack and Stripe (helpers/fakeGateways.js).
  fakeGatewayPort: Number(process.env.INTEGRATION_FAKE_GATEWAY_PORT || 18091),
  // Made-up gateway keys. They only ever reach the fake gateways.
  keys: {
    paystackLive: 'sk_live_integration_fake',
    paystackTest: 'sk_test_integration_fake',
    paystackWebhook: 'paystack_webhook_integration_fake',
    stripeLive: 'sk_live_integration_fake',
    stripeTest: 'sk_test_integration_fake',
    stripeWebhookLive: 'whsec_live_integration_fake',
    stripeWebhookTest: 'whsec_test_integration_fake',
    whopLive: 'whop_live_integration_fake',
    whopTest: 'whop_test_integration_fake',
    whopAccountLive: 'biz_live_integration',
    whopAccountTest: 'biz_test_integration',
    whopWebhookLive: 'ws_live_integration_fake_secret',
    whopWebhookTest: 'ws_test_integration_fake_secret',
  },
};
config.baseUrl = `http://127.0.0.1:${config.port}`;
config.fakeGatewayUrl = `http://127.0.0.1:${config.fakeGatewayPort}`;

function assertSafeDatabase() {
  const { host, name } = config.db;
  if (!/test/i.test(name)) {
    throw new Error(`[integration] Refusing to run: database "${name}" doesn't look like a test database (its name must contain "test").`);
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`[integration] Refusing to run: database host "${host}" isn't local. These tests only run against a throwaway local or CI database.`);
  }
}

module.exports = { config, assertSafeDatabase };
