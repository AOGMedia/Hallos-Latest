const freebiePaymentService = require('../services/freebiePaymentService');

/**
 * FreebiePaymentController
 *
 * Thin HTTP layer for freebie purchase endpoints.
 * All business logic lives in freebiePaymentService.
 */

/**
 * Initiate purchase for a paid freebie
 * POST /api/freebies/:id/purchase
 */
exports.initiatePurchase = async (req, res) => {
  try {
    const freebieId = req.params.id;
    const userId = req.user.id;
    const { currency, couponCode } = req.body;

    // Taken down by staff: can't be bought.
    if (require('../services/contentModerationService').isFreebieHidden(freebieId)) {
      return res.status(404).json({ success: false, message: 'Freebie not found' });
    }

    if (!currency) {
      return res.status(400).json({
        success: false,
        message: 'currency is required (NGN or USD)'
      });
    }

    // Fetch user email from DB since JWT may not include it
    const User = require('../models/User');
    const user = await User.findByPk(userId, { attributes: ['email'] });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const result = await freebiePaymentService.initiatePurchase({
      freebieId,
      userId,
      userEmail: user.email,
      currency: currency.toUpperCase(),
      couponCode
    });

    return res.status(200).json(result);
  } catch (error) {
    console.error('[FreebiePaymentController] initiatePurchase error:', error);

    const status = error.statusCode || 500;
    return res.status(status).json({
      success: false,
      message: error.message || 'Failed to initiate purchase',
      ...(error.alreadyPurchased && { alreadyPurchased: true })
    });
  }
};

/**
 * The buyer is back from checkout: has the purchase gone through?
 * POST /api/freebies/:id/verify-purchase  { paymentReference }
 *
 * Whop checkouts are confirmed with Whop and settled here if the webhook
 * hasn't yet. Paystack and Stripe purchases are settled only by their webhooks
 * (paymentRoutingService), so here they are only looked up: settling them from
 * this page as well could credit the creator twice. 202 { pending } until then.
 */
exports.verifyPurchase = async (req, res) => {
  try {
    const freebieId = req.params.id;
    const userId = req.user.id;
    const paymentReference = String(req.body.paymentReference || '').trim();
    if (!paymentReference || paymentReference.length > 255) {
      return res.status(400).json({ success: false, message: 'paymentReference is required' });
    }

    const whopAttempt = await require('../services/paymentAttemptService').findWhop(paymentReference);
    if (whopAttempt) {
      const result = await freebiePaymentService._verifyWhop({ freebieId, userId, attempt: whopAttempt });
      return res.status(result.pending ? 202 : 200).json(result);
    }

    const { FreebieAccess } = require('../models/freebieIndex');
    const access = await FreebieAccess.findOne({ where: { userId, freebieId } });
    if (access) {
      return res.status(200).json({ success: true, alreadyProcessed: true, message: 'Purchase verified. You now have full access.', freebieAccess: access });
    }
    return res.status(202).json({ success: false, pending: true, message: 'We’re confirming your payment. Your access will appear in a moment.' });
  } catch (error) {
    console.error('[FreebiePaymentController] verifyPurchase error:', error.message);
    if (error.name === 'WhopUnavailableError' || (error.name === 'WhopApiError' && !error.definite)) {
      return res.status(202).json({ success: false, pending: true, message: 'We couldn’t reach Whop just now. If you paid, your access will appear in a minute.' });
    }
    return res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to verify purchase' });
  }
};

/**
 * Revoke access (admin — manual refund support)
 * DELETE /api/freebies/access/revoke
 */
exports.revokeAccess = async (req, res) => {
  try {
    const adminId = req.user.id;
    const { freebieId, userId } = req.body;

    if (!freebieId || !userId) {
      return res.status(400).json({
        success: false,
        message: 'freebieId and userId are required'
      });
    }

    const result = await freebiePaymentService.revokeAccess({
      freebieId,
      userId: parseInt(userId),
      adminId
    });

    return res.status(200).json(result);
  } catch (error) {
    console.error('[FreebiePaymentController] revokeAccess error:', error);

    const status = error.statusCode || 500;
    return res.status(status).json({
      success: false,
      message: error.message || 'Failed to revoke access'
    });
  }
};

module.exports = exports;
