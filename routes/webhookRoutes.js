const express = require('express');
const router = express.Router();
const muxController = require('../controllers/muxController');
const webhookController = require('../controllers/webhookController');
const authMiddleware = require('../middleware/authMiddleware');
const requireSuperAdmin = require('../middleware/requireSuperAdmin');

// Mux webhook
router.post('/mux', 
    express.raw({ type: "application/json" }),
    muxController.handleMuxWebhook);

// Paystack webhook
router.post('/paystack',
    express.json(),
    webhookController.handlePaystackWebhook);

// Stripe webhook
router.post('/stripe',
    express.raw({ type: "application/json" }),
    webhookController.handleStripeWebhook);

// Webhook security management endpoints: super admins only. (They used to
// accept any signed-in account, which could block the gateways' webhooks.)
router.get('/security/stats',
    authMiddleware,
    requireSuperAdmin,
    webhookController.getWebhookSecurityStats);

router.post('/security/block-ip',
    authMiddleware,
    requireSuperAdmin,
    webhookController.blockIP);

router.post('/security/unblock-ip',
    authMiddleware,
    requireSuperAdmin,
    webhookController.unblockIP);

module.exports = router;