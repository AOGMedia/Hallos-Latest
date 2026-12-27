const gatewayMode = require('../../../services/gatewayModeService');

// Loaded on first use, so the module (and the server) never needs payment keys just to start.
const paystack = () => require('../../../config/paystack').paystackClient;
const stripe = () => require('../../../config/stripe').stripeClient;
const refundGateway = () => require('../../../services/refundGatewayService');

/**
 * Card payments for quiz class registrations, through the gateways the site
 * already uses: Paystack for naira, Stripe for dollars. Every payment carries
 * metadata.type = 'live_quiz_registration', so the payment webhooks hand it to
 * this module and never treat it as a content purchase.
 *
 * Checkout and verification run in the buyer's payment mode (payment test
 * accounts use test keys); refunds run in the mode the payment was made in.
 */
const TYPE = 'live_quiz_registration';
const TIMEOUT_MS = 20000;
const clientUrl = () => process.env.CLIENT_URL || 'https://hallos.net';
const quizUrl = (episodeId) => `${clientUrl()}/quiz-classes/${episodeId}`;

/** Paystack lets us choose the reference, so it is known before the gateway is called. */
const paystackReference = (paymentId) => `LQR-${paymentId}`;

const whop = () => require('../../whop');

/**
 * Opens a checkout. Returns { reference, url } (and `whop` details for an embedded Whop checkout).
 * `payment`: { id, episodeId, userId, amountMinor, currency, gateway }.
 */
function start({ payment, email, title }) {
  const metadata = { type: TYPE, paymentId: payment.id, episodeId: payment.episodeId, userId: String(payment.userId) };
  return gatewayMode.runCheckout(payment.userId, async () => {
    if (payment.gateway === 'whop') {
      // The buyer's Whop fee is added on top; the registration fee held is the price.
      const opened = await whop().checkout.start({
        kind: 'quiz_class',
        reference: `LQW-${payment.id}`,
        userId: payment.userId,
        title: `Quiz class: ${String(title).slice(0, 60)}`,
        currency: payment.currency,
        amountMinor: payment.amountMinor,
        metadata: { paymentId: payment.id, episodeId: payment.episodeId },
        returnUrl: `${quizUrl(payment.episodeId)}?payment=done`,
        whopMetadata: { type: TYPE, paymentId: payment.id },
      });
      return {
        reference: opened.reference,
        url: opened.checkoutUrl,
        whop: {
          checkoutConfigurationId: opened.checkoutConfigurationId,
          environment: opened.environment,
          returnUrl: opened.returnUrl,
          buyerFee: opened.buyerFee,
          total: opened.total,
        },
      };
    }
    if (payment.gateway === 'paystack') {
      const reference = paystackReference(payment.id);
      const { data } = await paystack().post(
        '/transaction/initialize',
        {
          email,
          amount: payment.amountMinor,
          currency: payment.currency,
          reference,
          metadata,
          callback_url: `${quizUrl(payment.episodeId)}?payment=done`,
        },
        { timeout: TIMEOUT_MS }
      );
      if (!data?.status || !data?.data?.authorization_url) throw new Error('Paystack did not open a checkout.');
      return { reference, url: data.data.authorization_url };
    }
    const session = await stripe().checkout.sessions.create(
      {
        mode: 'payment',
        payment_method_types: ['card'],
        customer_email: email,
        line_items: [
          {
            price_data: { currency: 'usd', unit_amount: payment.amountMinor, product_data: { name: `Quiz class: ${String(title).slice(0, 100)}` } },
            quantity: 1,
          },
        ],
        metadata,
        success_url: `${quizUrl(payment.episodeId)}?payment=done&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${quizUrl(payment.episodeId)}?payment=cancelled`,
      },
      { idempotencyKey: `hallos-lq-checkout-${payment.id}` }
    );
    return { reference: session.id, url: session.url };
  });
}

/**
 * Reads a gateway payment object (from a verified webhook or a verify call) into
 * { reference, paymentId, paid, amountMinor, currency, isTest }.
 */
function read(gateway, data) {
  if (gateway === 'whop') {
    // Built by modules/whop/settle.js after Whop confirmed the payment for the full amount.
    return {
      reference: data.reference,
      paymentId: data.metadata?.paymentId ?? null,
      paid: Boolean(data.paid),
      amountMinor: Number(data.amountMinor),
      currency: String(data.currency || '').toUpperCase(),
      isTest: data.livemode === false,
    };
  }
  if (gateway === 'paystack') {
    return {
      reference: data.reference,
      paymentId: data.metadata?.paymentId ?? null,
      paid: data.status === 'success',
      amountMinor: Number(data.amount),
      currency: String(data.currency || '').toUpperCase(),
      isTest: gatewayMode.isTestPayment('paystack', data),
    };
  }
  return {
    reference: data.id,
    paymentId: data.metadata?.paymentId ?? null,
    paid: data.payment_status === 'paid',
    amountMinor: Number(data.amount_total),
    currency: String(data.currency || '').toUpperCase(),
    isTest: gatewayMode.isTestPayment('stripe', data),
  };
}

/** Asks the gateway how a payment stands (when the buyer comes back from checkout). */
function verify({ gateway, reference, userId }) {
  if (gateway === 'whop') {
    // Whop confirms and settles in one step (modules/whop/checkout.confirm); nothing left to settle here.
    return whop()
      .checkout.confirm(reference, { via: 'verify' })
      .then(() => ({ reference, paid: false }));
  }
  return gatewayMode.runCheckout(userId, async () => {
    if (gateway === 'paystack') {
      const { data } = await paystack().get(`/transaction/verify/${encodeURIComponent(reference)}`, { timeout: TIMEOUT_MS });
      return read('paystack', data?.data || {});
    }
    return read('stripe', await stripe().checkout.sessions.retrieve(reference));
  });
}

/** Refunds a whole card payment back through its gateway, in the mode it was made in. */
const refund = ({ gateway, reference, idempotencyKey, isTest, note }) =>
  gatewayMode.runFixed(gateway, isTest ? 'test' : 'live', () => refundGateway().refund({ gateway, reference, idempotencyKey, note }));

const refundStatus = ({ gateway, refundId, isTest }) =>
  gatewayMode.runFixed(gateway, isTest ? 'test' : 'live', () => refundGateway().refundStatus({ gateway, refundId }));

module.exports = {
  TYPE, start, read, verify, refund, refundStatus, quizUrl,
  outcomeOf: (status) => refundGateway().outcomeOf(status),
  isDefiniteRefusal: (error) => error instanceof refundGateway().GatewayRefundError && error.definite,
};
