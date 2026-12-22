const express = require('express');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const authMiddleware = require('../../../middleware/authMiddleware');
const optionalAuth = require('../optionalAuth');
const c = require('../controllers/marketController');

/**
 * /api/marketplace (contract: Hallos-Frontend features/marketplace/README.md).
 *
 *   GET    /config                         settings + my seller state (visitors too)
 *   GET    /public/offers?q&type&page      browse (visitors too)
 *   GET    /public/stores/:slug            a store page (visitors too)
 *   GET    /public/offers/:id              an offer page (visitors too)
 *
 *   POST   /offers/:id/checkout            pay from the wallet { quantity } + Idempotency-Key
 *   GET    /orders/mine                    my orders
 *   GET    /orders/:id                     one of my orders
 *   POST   /orders/:id/confirm             I got it { stars, tags, comment }
 *   POST   /orders/:id/problem             report a problem { reason, text, photos }
 *   POST   /orders/:id/messages            { text, photos }
 *   POST   /orders/:id/cancel              the seller is late: full refund
 *   POST   /orders/:id/download            → { url }, the open is recorded
 *
 *   GET    /vendor                         my store (404: never applied)
 *   POST   /vendor/apply                   { displayName, country, description }
 *   PATCH  /vendor                         { displayName, store: { name, description, logoUrl, active } }
 *   POST   /vendor/onboarding              { returnUrl } → { url }
 *   GET    /vendor/offers                  my offers
 *   POST   /vendor/offers                  add one
 *   PATCH  /vendor/offers/:id              edit one
 *   DELETE /vendor/offers/:id              delete (switched off if it has orders)
 *   GET    /vendor/orders                  my store's orders
 *   POST   /vendor/orders/:id/deliver      { action: ship | deliver, ... }
 *   POST   /vendor/orders/:id/messages     { text, photos }
 *   POST   /vendor/orders/:id/cancel       { reason }: full refund to the buyer
 *   GET    /vendor/earnings                released, held and why
 *
 *   POST   /uploads/image                  multipart `image` → { url }
 */
const router = express.Router();

const perPerson = (name, max) =>
  rateLimit({
    windowMs: 60_000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id != null ? `mkt-${name}-user-${req.user.id}` : `mkt-${name}-${ipKeyGenerator(req.ip || '127.0.0.1')}`),
    message: { success: false, message: 'Too many tries. Wait a minute and try again.' },
  });
// Money moves: enough for real retries, not for hammering.
const moneyLimit = perPerson('money', 15);
// Writes that don't move money (offers, messages, store edits).
const writeLimit = perPerson('write', 60);
const uploadLimit = perPerson('upload', 30);

router.get('/config', optionalAuth, c.config);
router.get('/public/offers', optionalAuth, c.browse);
router.get('/public/stores/:slug', optionalAuth, c.store);
router.get('/public/offers/:id', optionalAuth, c.offer);

router.post('/offers/:id/checkout', authMiddleware, moneyLimit, c.checkout);
// Before /orders/:id, so "mine" is never read as an id.
router.get('/orders/mine', authMiddleware, c.myOrders);
router.get('/orders/:id', authMiddleware, c.order);
router.post('/orders/:id/confirm', authMiddleware, moneyLimit, c.confirm);
router.post('/orders/:id/problem', authMiddleware, writeLimit, c.problem);
router.post('/orders/:id/messages', authMiddleware, writeLimit, c.message);
router.post('/orders/:id/cancel', authMiddleware, moneyLimit, c.cancelLate);
router.post('/orders/:id/download', authMiddleware, writeLimit, c.download);

router.get('/vendor', authMiddleware, c.vendor);
router.post('/vendor/apply', authMiddleware, writeLimit, c.apply);
router.patch('/vendor', authMiddleware, writeLimit, c.updateVendor);
router.post('/vendor/onboarding', authMiddleware, writeLimit, c.onboarding);
router.get('/vendor/offers', authMiddleware, c.myOffers);
router.post('/vendor/offers', authMiddleware, writeLimit, c.createOffer);
router.patch('/vendor/offers/:id', authMiddleware, writeLimit, c.updateOffer);
router.delete('/vendor/offers/:id', authMiddleware, writeLimit, c.deleteOffer);
router.get('/vendor/orders', authMiddleware, c.vendorOrders);
router.post('/vendor/orders/:id/deliver', authMiddleware, writeLimit, c.deliver);
router.post('/vendor/orders/:id/messages', authMiddleware, writeLimit, c.vendorMessage);
router.post('/vendor/orders/:id/cancel', authMiddleware, moneyLimit, c.vendorCancel);
router.get('/vendor/earnings', authMiddleware, c.earnings);

router.post('/uploads/image', authMiddleware, uploadLimit, c.receiveImage, c.uploadImage);

// Anything else under /api/marketplace.
router.use((req, res) => res.status(404).json({ success: false, message: 'Not found.' }));

module.exports = router;
