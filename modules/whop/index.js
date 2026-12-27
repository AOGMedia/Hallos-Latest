/**
 * Whop: a payment gateway alongside Paystack and Stripe.
 *
 * Super admins choose which gateway serves naira and dollar checkouts and
 * which pays out naira withdrawals (services/gatewaySelectionService.js). This
 * module does everything Whop-specific:
 *
 *   checkout   open a checkout (checkout.start) and confirm a payment (checkout.confirm)
 *   settle     run the platform's normal settlement for each kind of checkout
 *   webhooks   POST /api/webhooks/whop: signed events (payments, refunds, disputes, payouts)
 *   (refunds through Whop live in services/refundGatewayService.js with the other gateways)
 *   payouts    creator withdrawals through Whop (when switched on)
 *   reconcile  every 5 minutes: settle Whop payments whose webhook never came,
 *              close abandoned checkouts, watch the webhook endpoint and the payout balance
 *   api        the Whop API calls, normalised; client.js does retries, idempotency and the circuit breaker
 *
 * Keys come from the environment (see .env.example): WHOP_API_KEY, WHOP_ACCOUNT_ID,
 * WHOP_WEBHOOK_SECRET, and the WHOP_SANDBOX_* set for test mode. Without them Whop
 * can't be switched on and nothing else is affected.
 */
require('./settings');

module.exports = {
  get checkout() {
    return require('./checkout');
  },
  get api() {
    return require('./api');
  },
  get config() {
    return require('./config');
  },
  get webhooks() {
    return require('./webhooks');
  },
  get payouts() {
    return require('./payouts');
  },
  get reconcile() {
    return require('./reconcile');
  },
  get client() {
    return require('./client');
  },
  start() {
    try {
      require('./reconcile').start();
    } catch (error) {
      console.error('⚠️ Whop reconciler could not start:', error.message);
    }
  },
};
