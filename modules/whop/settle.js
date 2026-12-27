/**
 * What happens once a Whop payment is confirmed (see checkout.confirm). Each
 * kind of checkout runs the same platform code Paystack and Stripe payments
 * run, so access, creator earnings, commissions, coupons and test-payment
 * rules are identical whichever gateway took the money:
 *
 *   purchase    paymentRoutingService.processSuccessfulPayment (videos, live
 *               classes, series, freebies bought through /payments, courses),
 *               then the course enrolment, the transaction log and the emails
 *   freebie     freebiePaymentService.completePurchase (the direct freebie checkout)
 *   topup       credit the wallet under the top-up's own reference
 *   campaign    mark the event registration paid and send the access email
 *   quiz_class  modules/liveQuiz settles the registration
 *
 * Amounts credited are the item's price, never the buyer's Whop fee on top.
 * Everything here is safe to run twice: each step checks what's already recorded.
 * Emails go out after settlement and never hold it up.
 */
const sequelize = require('../../config/db');

const later = (label, fn) => {
  setImmediate(() => {
    Promise.resolve()
      .then(fn)
      .catch((error) => console.error(`[Whop] ${label} failed:`, error.message));
  });
};

/** The payment as the platform's settlement code reads it. */
function paymentData(attempt, payment) {
  return {
    id: payment.id,
    livemode: attempt.mode !== 'test',
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
    metadata: {
      ...attempt.metadata,
      userId: attempt.userId == null ? '' : String(attempt.userId),
      contentType: attempt.contentType,
      contentId: attempt.contentId,
    },
  };
}

const isTest = (attempt) => attempt.mode === 'test';

async function settlePurchase(attempt, payment) {
  const PaymentRoutingService = require('../../services/paymentRoutingService');
  const routing = new PaymentRoutingService();
  const data = paymentData(attempt, payment);
  const result = await routing.processSuccessfulPayment({ paymentData: data, currency: attempt.currency, gateway: 'whop', reference: attempt.reference });
  const purchase = result.purchase;
  if (result.alreadyProcessed || !purchase) return { kind: 'purchase', purchaseId: purchase?.id ?? null, already: Boolean(result.alreadyProcessed) };

  const meta = attempt.metadata || {};
  const userId = attempt.userId;
  const amount = attempt.amountMinor / 100;

  if (attempt.contentType === 'course') {
    const CourseEnrollmentService = require('../../services/courseEnrollmentService');
    const accessType = meta.accessType || 'individual';
    await new CourseEnrollmentService().createEnrollment({
      userId,
      courseId: accessType === 'individual' ? attempt.contentId : null,
      purchaseId: purchase.id,
      studentName: meta.studentName || 'N/A',
      studentEmail: meta.studentEmail || payment.customerEmail || 'N/A',
      studentPhone: meta.studentPhone || 'N/A',
      accessType,
      expiresAt: meta.expiresAt ? new Date(meta.expiresAt) : null,
    });
  }

  try {
    const Transaction = require('../../models/Transaction');
    await Transaction.create({
      userId,
      transactionType: 'purchase',
      amount,
      currency: attempt.currency,
      referenceType: 'purchase',
      referenceId: purchase.id,
      description: `Purchase of ${attempt.contentType} via Whop`,
      metadata: { reference: attempt.reference, gateway: 'whop', whopPaymentId: payment.id, buyerFee: attempt.buyerFeeMinor / 100 },
    });
  } catch (error) {
    console.error('[Whop] Could not log the purchase transaction:', error.message);
  }

  later('Purchase emails', () => sendPurchaseEmails({ userId, contentType: attempt.contentType, contentId: attempt.contentId, amount, currency: attempt.currency }));
  return { kind: 'purchase', purchaseId: purchase.id, already: false, contentType: attempt.contentType, contentId: attempt.contentId };
}

/** The same emails the Paystack and Stripe webhooks send. */
async function sendPurchaseEmails({ userId, contentType, contentId, amount, currency }) {
  const User = require('../../models/User');
  const email = require('../../utils/email');
  const user = await User.findByPk(userId);
  if (!user) return;
  let content = null;
  if (contentType === 'video') content = await require('../../models/Video').findByPk(contentId);
  else if (contentType === 'live_class') content = await require('../../models/liveClass').findByPk(contentId);
  else if (contentType === 'live_series') {
    const { LiveSeries, LiveSession } = require('../../models/liveSeriesIndex');
    content = await LiveSeries.findByPk(contentId);
    if (content) content.totalSessions = await LiveSession.count({ where: { seriesId: content.id } });
  } else if (contentType === 'course' && contentId) {
    const Course = require('../../models/Course');
    const Department = require('../../models/Department');
    content = await Course.findByPk(contentId, { include: [{ model: Department, as: 'department', attributes: ['name'] }] });
  }
  if (!content) return;
  if (contentType === 'course') {
    await email.sendCourseEnrollmentConfirmationEmail(user.email, user.firstname, content.name, amount, currency, content.department?.name || 'General');
    return;
  }
  const creator = content.userId ? await User.findByPk(content.userId) : null;
  if (contentType === 'live_series') {
    await email.sendLiveSeriesPurchaseEmail(user.email, user.firstname, content.title, content.totalSessions || 0, amount, currency, content.startDate);
    if (creator) await email.sendSaleNotificationEmail(creator.email, creator.firstname, content.title, user.firstname, amount, currency);
    return;
  }
  await email.sendPurchaseConfirmationEmail(user.email, user.firstname, content.title, amount);
  if (creator) await email.sendSaleNotificationEmail(creator.email, creator.firstname, content.title, user.firstname, amount);
}

async function settleFreebie(attempt) {
  const freebiePayments = require('../../services/freebiePaymentService');
  const meta = attempt.metadata || {};
  const result = await freebiePayments.completePurchase({
    freebieId: attempt.contentId,
    userId: attempt.userId,
    paymentReference: attempt.reference,
    currency: attempt.currency,
    amountPaid: attempt.amountMinor / 100,
    couponId: meta.couponId || null,
    isTest: isTest(attempt),
  });
  return { kind: 'freebie', already: Boolean(result.alreadyProcessed), contentId: attempt.contentId };
}

async function settleTopUp(attempt, payment) {
  const gatewayMode = require('../../services/gatewayModeService');
  const amount = attempt.amountMinor / 100;
  const existing = await sequelize.query(
    "SELECT 1 FROM financial_transactions WHERE transaction_type = 'credit' AND reference = :reference LIMIT 1",
    { replacements: { reference: attempt.reference }, type: sequelize.QueryTypes.SELECT }
  );
  if (existing.length) return { kind: 'topup', already: true, amount, currency: attempt.currency };
  if (isTest(attempt)) {
    await gatewayMode.recordTestPayment({ reference: attempt.reference, gateway: 'whop', kind: 'topup', userId: attempt.userId, amount, currency: attempt.currency });
    return { kind: 'topup', already: false, testMode: true, amount, currency: attempt.currency };
  }
  const MultiCurrencyWalletService = require('../../services/multiCurrencyWalletService');
  try {
    await new MultiCurrencyWalletService().creditWallet({
      userId: attempt.userId,
      currency: attempt.currency,
      amount,
      reference: attempt.reference,
      description: 'Wallet top-up via Whop',
      metadata: { gateway: 'whop', type: 'topup', externalReference: payment.id },
    });
  } catch (error) {
    const duplicate = error.name === 'SequelizeUniqueConstraintError' || error.parent?.code === '23505' || error.original?.code === '23505';
    if (!duplicate) throw error;
    return { kind: 'topup', already: true, amount, currency: attempt.currency };
  }
  return { kind: 'topup', already: false, amount, currency: attempt.currency };
}

async function settleCampaign(attempt) {
  const { settleCampaign: confirmRegistration } = require('../../services/stuckPaymentsService');
  const outcome = await confirmRegistration({ reference: attempt.reference });
  return { kind: 'campaign', already: Boolean(outcome.already) };
}

async function settleQuizClass(attempt) {
  const liveQuiz = require('../liveQuiz');
  const outcome = await liveQuiz.handleGatewayPayment('whop', {
    reference: attempt.reference,
    metadata: { paymentId: attempt.metadata?.paymentId ?? null },
    paid: true,
    amountMinor: attempt.amountMinor,
    currency: attempt.currency,
    livemode: attempt.mode !== 'test',
  });
  if (!outcome?.handled) throw new Error(`Quiz class payment ${attempt.reference} wasn’t found.`);
  return { kind: 'quiz_class', confirmed: Boolean(outcome.confirmed), refundReason: outcome.refundReason ?? null };
}

const SETTLERS = {
  purchase: settlePurchase,
  freebie: settleFreebie,
  topup: settleTopUp,
  campaign: settleCampaign,
  quiz_class: settleQuizClass,
};

async function settle(attempt, payment) {
  const run = SETTLERS[attempt.kind];
  if (!run) throw new Error(`Unknown Whop checkout kind: ${attempt.kind}`);
  return run(attempt, payment);
}

module.exports = { settle, paymentData, sendPurchaseEmails };
