const { handle } = require('../http');
const vendors = require('../services/vendors');
const offers = require('../services/offers');
const buying = require('../services/buying');
const selling = require('../services/selling');
const uploads = require('../services/uploads');

/**
 * The website's marketplace actions (Hallos-Frontend features/marketplace/api.ts).
 * Thin on purpose: read the request, call a service, send the result.
 */

// Anyone (signed in or not)
exports.config = handle((req) => vendors.config(req.user), 'Reading marketplace settings');
exports.browse = handle((req) => offers.browse(req.user, req.query), 'Browsing offers');
exports.store = handle((req) => vendors.publicStore(req.user, req.params.slug), 'Reading a store');
exports.offer = handle((req) => offers.page(req.user, req.params.id), 'Reading an offer');

// Buyers
exports.checkout = handle((req) => buying.checkout(req.user, req.params.id, req.body, buying.idempotencyKey(req)), 'Checking out', { status: 201 });
exports.myOrders = handle((req) => buying.listMine(req.user), 'Listing my orders');
exports.order = handle((req) => buying.get(req.user, req.params.id), 'Reading an order');
exports.confirm = handle((req) => buying.confirm(req.user, req.params.id, req.body), 'Confirming an order');
exports.problem = handle((req) => buying.reportProblem(req.user, req.params.id, req.body), 'Reporting a problem');
exports.message = handle((req) => buying.sendMessage(req.user, req.params.id, req.body), 'Sending a buyer message');
exports.cancelLate = handle((req) => buying.cancelLate(req.user, req.params.id), 'Cancelling a late order');
exports.download = handle((req) => buying.openDownload(req.user, req.params.id), 'Opening a download');

// Sellers
exports.vendor = handle((req) => vendors.mine(req.user), 'Reading my store');
exports.apply = handle((req) => vendors.apply(req.user, req.body), 'Applying to sell', { status: 201 });
exports.updateVendor = handle((req) => vendors.update(req.user, req.body), 'Updating my store');
exports.onboarding = handle((req) => vendors.onboarding(req.user, req.body), 'Starting payouts setup');
exports.myOffers = handle((req) => offers.mine(req.user), 'Listing my offers');
exports.createOffer = handle((req) => offers.create(req.user, req.body), 'Adding an offer', { status: 201 });
exports.updateOffer = handle((req) => offers.update(req.user, req.params.id, req.body), 'Editing an offer');
exports.deleteOffer = handle((req) => offers.remove(req.user, req.params.id), 'Deleting an offer', { status: 204 });
exports.vendorOrders = handle((req) => selling.list(req.user), 'Listing store orders');
exports.deliver = handle((req) => selling.deliver(req.user, req.params.id, req.body), 'Delivering an order');
exports.vendorMessage = handle((req) => selling.sendMessage(req.user, req.params.id, req.body), 'Sending a seller message');
exports.vendorCancel = handle((req) => selling.cancel(req.user, req.params.id, req.body), 'Cancelling a store order');
exports.earnings = handle((req) => selling.earnings(req.user), 'Reading earnings');

// Photos
exports.receiveImage = uploads.receive;
exports.uploadImage = handle((req) => uploads.saveImage(req), 'Uploading a photo', { status: 201 });
