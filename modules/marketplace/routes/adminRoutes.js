const express = require('express');
const authMiddleware = require('../../../middleware/authMiddleware');
const requirePermission = require('../../../middleware/requirePermission');
const a = require('../controllers/adminController');

/**
 * Staff routes, mounted at /api/admin/marketplace before the rest of /api/admin
 * (contract: hallos-admin features/marketplace/README.md). Every route names
 * its permission (config/staffPermissions.js); super admins pass all of them.
 * Changes are recorded by the staff action log (middleware/staffActionLogger.js).
 */
const router = express.Router();
const view = requirePermission('marketplace.view');
const sellers = requirePermission('marketplace.sellers');
const disputes = requirePermission('marketplace.disputes');

router.use(authMiddleware);

// Before /stores/:id and /cases/:id, so "counts" is never read as an id.
router.get('/stores/counts', view, a.storeCounts);
router.get('/stores', view, a.stores);
router.get('/stores/:id', view, a.store);
router.post('/stores/:id/approve', sellers, a.approve);
router.post('/stores/:id/reject', sellers, a.reject);
router.post('/stores/:id/suspend', sellers, a.suspend);
router.post('/stores/:id/reinstate', sellers, a.reinstate);

router.get('/cases/counts', view, a.caseCounts);
router.get('/cases', view, a.cases);
router.get('/cases/:id', view, a.case);
router.post('/cases/:id/decide', disputes, a.decide);

// Anything else here ends here, so it never falls through to the other admin routes.
router.use((req, res) => res.status(404).json({ success: false, message: 'Not found.' }));

module.exports = router;
