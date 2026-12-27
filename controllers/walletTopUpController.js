const { stripeClient } = require('../config/stripe');
const { paystackClient } = require('../config/paystack');
const MultiCurrencyWalletService = require('../services/multiCurrencyWalletService');
const sequelize = require('../config/db');
const { Op } = require('sequelize');
const gatewayMode = require('../services/gatewayModeService');

const walletService = new MultiCurrencyWalletService();

/**
 * Wallet Top-Up Controller
 * 
 * Handles direct wallet top-ups via payment gateways:
 * - Stripe for USD
 * - Paystack for NGN
 * 
 * Security Features:
 * - Idempotency: Prevents double-crediting with same reference
 * - User validation: Ensures authenticated user matches payment
 * - Payment verification: Validates payment status before crediting
 */

/**
 * Initialize wallet top-up (create payment intent/transaction)
 * POST /api/wallet/topup/initialize
 * Body: { currency: 'NGN' | 'USD', amount: number }
 */
exports.initializeTopUp = async (req, res) => {
  try {
    const userId = req.user.id;
    const { currency, amount } = req.body;

    // Validate input
    if (!currency || !amount) {
      return res.status(400).json({
        success: false,
        message: 'Currency and amount are required'
      });
    }

    walletService.validateCurrency(currency);
    walletService.validateAmount(amount);

    // Minimum top-up amounts
    // Editable in the admin (Platform settings); defaults ₦1,000 and $1 as before.
    const settings = require('../services/platformSettingsService');
    const minimums = { NGN: settings.get('min_topup_ngn'), USD: settings.get('min_topup_usd') };
    if (amount < minimums[currency]) {
      return res.status(400).json({
        success: false,
        message: `Minimum top-up is ${minimums[currency]} ${currency}`
      });
    }

    // Fetch user email from DB since JWT only contains id and role
    const User = sequelize.models.User;
    const user = await User.findByPk(userId, { attributes: ['id', 'email'] });
    if (!user || !user.email) {
      return res.status(400).json({ success: false, message: 'User email not found' });
    }

    const reference = `topup_${Date.now()}_${userId}_${Math.random().toString(36).substring(2, 9)}`;

    // The gateway chosen for this currency (admin → Payments → Gateways), failing over if it's down.
    const gatewaySelection = require('../services/gatewaySelectionService');
    const opened = await gatewaySelection.withFailover(currency, (gateway, { failoverFrom }) =>
      gateway === 'whop'
        ? openWhopTopUp({ userId, currency, amount, reference, failoverFrom })
        : openGatewayTopUp({ gateway, userId, user, currency, amount, reference, failoverFrom })
    );
    return res.status(200).json(opened);

  } catch (error) {
    console.error('[Wallet Top-Up] Initialize error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to initialize wallet top-up'
    });
  }
};

/** A top-up through Whop: the buyer's Whop fee is added on top; the wallet gets the amount asked for. */
async function openWhopTopUp({ userId, currency, amount, reference, failoverFrom }) {
  const whop = require('../modules/whop');
  const opened = await whop.checkout.start({
    kind: 'topup',
    reference,
    userId,
    title: 'Hallos wallet top-up',
    currency,
    amountMinor: Math.round(amount * 100),
    whopMetadata: { type: 'wallet_topup' },
    failoverFrom,
  });
  return {
    success: true,
    gateway: 'whop',
    authorizationUrl: opened.checkoutUrl,
    checkoutConfigurationId: opened.checkoutConfigurationId,
    environment: opened.environment,
    returnUrl: opened.returnUrl,
    reference,
    amount,
    buyerFee: opened.buyerFee,
    total: opened.total,
    currency,
    ...(failoverFrom ? { failoverFrom } : {})
  };
}

/** A top-up through Paystack (NGN) or Stripe (USD), exactly as before Whop. */
async function openGatewayTopUp({ gateway, userId, user, currency, amount, reference, failoverFrom }) {
  const track = (extra = {}) =>
    require('../services/paymentAttemptService').track({
      reference,
      gateway,
      mode: gatewayMode.modeFor(gateway),
      kind: 'topup',
      userId,
      title: 'Wallet top-up',
      currency,
      amountMinor: Math.round(amount * 100),
      failoverFrom,
      ...extra
    });

  if (gateway === 'stripe') {
    // Stripe Checkout Session - returns hosted payment URL (same pattern as paymentService.js)
    const session = await stripeClient.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: 'usd',
            unit_amount: Math.round(amount * 100),
            product_data: {
              name: 'Wallet Top-Up',
              description: `Add ${amount} USD to your wallet`
            }
          },
          quantity: 1
        }
      ],
      customer_email: user.email,
      metadata: {
        userId: userId.toString(),
        type: 'wallet_topup',
        reference
      },
      success_url: `${process.env.CLIENT_URL}/payments/verify?reference=${reference}&gateway=stripe&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.CLIENT_URL}/payments/verify?cancelled=true`
    });

    await track();
    return {
      success: true,
      gateway: 'stripe',
      authorizationUrl: session.url,  // consistent with Paystack response
      sessionId: session.id,
      reference,
      amount,
      currency,
      ...(failoverFrom ? { failoverFrom } : {})
    };

  } else if (gateway === 'paystack') {
    // Paystack Transaction
    const amountInKobo = Math.round(amount * 100);

    const response = await paystackClient.post('/transaction/initialize', {
      email: user.email,
      amount: amountInKobo,
      currency: 'NGN',
      reference,
      metadata: {
        userId,
        type: 'wallet_topup',
        custom_fields: [
          {
            display_name: 'User ID',
            variable_name: 'user_id',
            value: userId.toString()
          }
        ]
      },
      callback_url: `${process.env.CLIENT_URL}/payments/verify?reference=${reference}&gateway=paystack`
    });

    if (!response.data.status) {
      throw new Error(response.data.message || 'Failed to initialize Paystack transaction');
    }

    await track();
    return {
      success: true,
      gateway: 'paystack',
      authorizationUrl: response.data.data.authorization_url,
      accessCode: response.data.data.access_code,
      reference,
      amount,
      currency,
      ...(failoverFrom ? { failoverFrom } : {})
    };
  }
  throw new Error(`Top-ups in ${currency} aren’t supported through ${gateway}.`);
}

/**
 * Verify and complete wallet top-up
 * POST /api/wallet/topup/verify
 * Body: { reference: string, gateway: 'stripe' | 'paystack', paymentIntentId?: string }
 */
exports.verifyTopUp = async (req, res) => {
  try {
    const authenticatedUserId = req.user.id;
    const { reference, gateway, sessionId } = req.body;
    const { v4: uuidv4 } = require('uuid');

    if (!reference || !gateway) {
      return res.status(400).json({
        success: false,
        message: 'Reference and gateway are required'
      });
    }

    // A Whop top-up is confirmed from its own record (the gateway param is only a hint).
    const whopAttempt = await require('../services/paymentAttemptService').findWhop(reference);
    if (whopAttempt) return verifyWhopTopUp(req, res, whopAttempt, authenticatedUserId);
    if (gateway === 'whop') {
      return res.status(404).json({ success: false, message: 'We couldn’t find that top-up.' });
    }

    // Generate idempotency key for this transaction
    const idempotencyKey = uuidv4();

    // SECURITY: Check if this reference has already been processed (idempotency)
    const WalletTransaction = sequelize.models.WalletTransaction;
    if (WalletTransaction) {
      const existingTransaction = await WalletTransaction.findOne({
        where: {
          reference: reference
        }
      });

      if (existingTransaction) {
        // The payment webhook may have credited it first: that's a success for
        // the person who paid, not an error.
        const WalletAccount = sequelize.models.WalletAccount;
        const ownWallet = WalletAccount
          ? await WalletAccount.findOne({ where: { id: existingTransaction.wallet_account_id, user_id: authenticatedUserId } })
          : null;
        if (ownWallet && existingTransaction.transaction_type === 'credit') {
          return res.status(200).json({
            success: true,
            alreadyProcessed: true,
            message: 'Top-up already credited',
            transaction: {
              reference,
              amount: Number(existingTransaction.amount) / 100,
              currency: existingTransaction.currency,
              gateway
            }
          });
        }
        return res.status(400).json({
          success: false,
          message: 'This payment has already been processed'
        });
      }
    }

    let paymentData;
    let userId;
    let amount;
    let currency;

    if (gateway === 'stripe') {
      if (!sessionId) {
        return res.status(400).json({
          success: false,
          message: 'Session ID is required for Stripe'
        });
      }

      const session = await stripeClient.checkout.sessions.retrieve(sessionId);

      if (!session) {
        return res.status(404).json({ success: false, message: 'Payment session not found' });
      }

      if (session.metadata.reference !== reference) {
        return res.status(400).json({ success: false, message: 'Payment reference mismatch' });
      }

      if (session.payment_status !== 'paid') {
        return res.status(400).json({ success: false, message: `Payment status: ${session.payment_status}` });
      }

      userId = parseInt(session.metadata.userId);
      amount = session.amount_total / 100;
      currency = 'USD';
      paymentData = session;

    } else if (gateway === 'paystack') {
      // Verify Paystack payment
      const response = await paystackClient.get(`/transaction/verify/${reference}`);

      if (!response.data.status || response.data.data.status !== 'success') {
        return res.status(400).json({
          success: false,
          message: 'Payment verification failed'
        });
      }

      userId = parseInt(response.data.data.metadata.userId);
      amount = response.data.data.amount / 100;
      currency = 'NGN';
      paymentData = response.data.data;

    } else {
      return res.status(400).json({
        success: false,
        message: 'Invalid gateway'
      });
    }

    // SECURITY: Verify that the authenticated user matches the payment user
    if (userId !== authenticatedUserId) {
      console.error(`[Wallet Top-Up] User mismatch: authenticated=${authenticatedUserId}, payment=${userId}`);
      return res.status(403).json({
        success: false,
        message: 'Unauthorized: User mismatch'
      });
    }

    // Test money never reaches a real balance: record it and say so.
    if (gatewayMode.isTestPayment(gateway, paymentData)) {
      await gatewayMode.recordTestPayment({ reference, gateway, kind: 'topup', userId, amount, currency });
      return res.status(200).json({
        success: true,
        testMode: true,
        message: `Test top-up of ${amount} ${currency} received. Test money isn’t added to your balance.`,
        transaction: { reference, amount, currency, gateway }
      });
    }

    // Credit the wallet
    const result = await walletService.creditWallet({
      userId,
      currency,
      amount,
      reference,
      description: `Wallet top-up via ${gateway}`,
      metadata: {
        gateway,
        paymentId: paymentData.id,
        type: 'topup',
        idempotencyKey,
        externalReference: gateway === 'stripe' ? sessionId : reference
      }
    });

    console.log(`[Wallet Top-Up] Successfully credited ${amount} ${currency} to user ${userId}`);

    return res.status(200).json({
      success: true,
      message: `Successfully topped up ${amount} ${currency}`,
      wallet: result,
      transaction: {
        reference,
        amount,
        currency,
        gateway
      }
    });

  } catch (error) {
    console.error('[Wallet Top-Up] Verify error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to verify wallet top-up'
    });
  }
};

/** Confirms a Whop top-up for the person who started it. 202 { pending } while Whop hasn't confirmed. */
async function verifyWhopTopUp(req, res, attempt, authenticatedUserId) {
  if (attempt.kind !== 'topup' || attempt.userId !== authenticatedUserId) {
    return res.status(403).json({ success: false, message: 'Unauthorized: User mismatch' });
  }
  const whop = require('../modules/whop');
  try {
    const outcome = await whop.checkout.confirm(attempt.reference, { paymentId: req.body.paymentId || req.query.payment || null, via: 'verify' });
    const transaction = { reference: attempt.reference, amount: attempt.amountMinor / 100, currency: attempt.currency, gateway: 'whop' };
    if (outcome.status === 'succeeded') {
      if (attempt.mode === 'test') {
        return res.status(200).json({
          success: true,
          testMode: true,
          message: `Test top-up of ${transaction.amount} ${transaction.currency} received. Test money isn’t added to your balance.`,
          transaction
        });
      }
      return res.status(200).json({
        success: true,
        alreadyProcessed: Boolean(outcome.already),
        message: outcome.already ? 'Top-up already credited' : `Successfully topped up ${transaction.amount} ${transaction.currency}`,
        transaction
      });
    }
    if (outcome.status === 'pending') {
      return res.status(202).json({ success: false, pending: true, message: 'We’re waiting for Whop to confirm your payment. This usually takes a few seconds.', transaction });
    }
    return res.status(400).json({ success: false, message: outcome.message || 'Payment verification failed' });
  } catch (error) {
    console.error('[Wallet Top-Up] Whop verify error:', error.message);
    if (error.name === 'WhopUnavailableError' || (error.name === 'WhopApiError' && !error.definite)) {
      return res.status(202).json({ success: false, pending: true, message: 'We couldn’t reach Whop just now. If you paid, your balance will update in a minute.' });
    }
    return res.status(500).json({ success: false, message: error.message || 'Failed to verify wallet top-up' });
  }
}

/**
 * Get top-up history
 * GET /api/wallet/topup/history?currency=NGN&limit=20&offset=0
 */
exports.getTopUpHistory = async (req, res) => {
  try {
    const userId = req.user.id;
    const { currency, limit = 20, offset = 0 } = req.query;

    const WalletTransaction = sequelize.models.WalletTransaction;

    if (!WalletTransaction) {
      return res.status(500).json({
        success: false,
        message: 'Wallet transaction model not available'
      });
    }

    const where = {
      transaction_type: 'credit'
    };

    // Filter by currency if specified
    if (currency) {
      walletService.validateCurrency(currency);
      
      // Get wallet account for this currency
      const wallet = await walletService.getWalletAccount(userId, currency.toUpperCase());
      if (wallet) {
        where.wallet_account_id = wallet.id;
      } else {
        // No wallet for this currency, return empty
        return res.status(200).json({
          success: true,
          transactions: [],
          pagination: {
            total: 0,
            limit: parseInt(limit),
            offset: parseInt(offset),
            pages: 0
          }
        });
      }
    } else {
      // Get all user's wallets
      const wallets = await walletService.getAllWalletBalances(userId);
      const walletIds = Object.values(wallets).map(w => w.id).filter(id => id);
      
      if (walletIds.length === 0) {
        return res.status(200).json({
          success: true,
          transactions: [],
          pagination: {
            total: 0,
            limit: parseInt(limit),
            offset: parseInt(offset),
            pages: 0
          }
        });
      }
      
      where.wallet_account_id = { [Op.in]: walletIds };
    }

    // Filter for top-up transactions only using JSONB query
    where.metadata = {
      [Op.contains]: { type: 'topup' }
    };

    const { count, rows } = await WalletTransaction.findAndCountAll({
      where,
      limit: parseInt(limit),
      offset: parseInt(offset),
      order: [['created_at', 'DESC']]
    });

    return res.status(200).json({
      success: true,
      transactions: rows,
      pagination: {
        total: count,
        limit: parseInt(limit),
        offset: parseInt(offset),
        pages: Math.ceil(count / limit)
      }
    });

  } catch (error) {
    console.error('[Wallet Top-Up] Get history error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch top-up history'
    });
  }
};

module.exports = exports;
