const { handle } = require('../http');
const admin = require('../services/admin');

/** Staff marketplace screens (hallos-admin features/marketplace/api.ts). Thin: read, call, send. */
exports.stores = handle((req) => admin.stores(req.query), 'Listing stores');
exports.storeCounts = handle(() => admin.storeCounts(), 'Counting stores');
exports.store = handle((req) => admin.store(req.params.id), 'Reading a store');
exports.approve = handle((req) => admin.approve(req.user, req.params.id), 'Approving a store');
exports.reject = handle((req) => admin.reject(req.user, req.params.id, req.body ?? {}), 'Rejecting a store');
exports.suspend = handle((req) => admin.suspend(req.user, req.params.id, req.body ?? {}), 'Suspending a store');
exports.reinstate = handle((req) => admin.reinstate(req.user, req.params.id, req.body ?? {}), 'Reinstating a store');

exports.cases = handle((req) => admin.cases(req.query), 'Listing held payments');
exports.caseCounts = handle(() => admin.caseCounts(), 'Counting held payments');
exports.case = handle((req) => admin.caseDetail(req.params.id), 'Reading a held payment');
exports.decide = handle((req) => admin.decide(req.user, req.params.id, req.body ?? {}), 'Deciding a held payment');
