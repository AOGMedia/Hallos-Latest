const Stripe = require('stripe');

if (!process.env.STRIPE_SECRET_KEY) {
  console.error("FATAL: STRIPE_SECRET_KEY is missing from .env");
}

// The integration tests point this at a local fake Stripe. Only honoured when
// NODE_ENV is "test", so a stray setting can never redirect real payments.
const testApi = process.env.NODE_ENV === 'test' && process.env.STRIPE_API_BASE_FOR_TESTS
  ? new URL(process.env.STRIPE_API_BASE_FOR_TESTS)
  : null;
const options = testApi
  ? { host: testApi.hostname, port: testApi.port, protocol: testApi.protocol.replace(':', ''), maxNetworkRetries: 0 }
  : undefined;

const liveClient = new Stripe(process.env.STRIPE_SECRET_KEY, options);
let testClient = null;
const getTestClient = () => {
  if (!testClient && process.env.STRIPE_TEST_SECRET_KEY) testClient = new Stripe(process.env.STRIPE_TEST_SECRET_KEY, options);
  return testClient;
};

/**
 * The live Stripe client, or the test one inside a buyer checkout, webhook or
 * refund that runs in test mode (see services/gatewayModeService.js).
 * Everywhere else — payouts, withdrawals, admin — it is the live client, as before.
 */
const stripeClient = new Proxy(liveClient, {
  get(target, property) {
    const { modeFor, secretKeyFor } = require('../services/gatewayModeService');
    let client = target;
    if (modeFor('stripe') === 'test') {
      secretKeyFor('stripe'); // throws a clear error if test keys aren't set up
      client = getTestClient();
    }
    const value = client[property];
    return typeof value === 'function' ? value.bind(client) : value;
  },
});

module.exports = {
  stripeClient,
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
  STRIPE_PUBLIC_KEY: process.env.STRIPE_PUBLIC_KEY,
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET
};
