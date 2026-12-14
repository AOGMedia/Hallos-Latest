const { handle } = require('../http');
const classes = require('../services/classes');
const { publicConfig } = require('../limits');
const { canHost } = require('../access');
const { LiveQuizError } = require('../errors');

/**
 * The host's quiz builder on the website. Thin on purpose: read the request,
 * call a service, send the result.
 */
exports.config = handle(async (req) => ({ ...publicConfig(), canHost: await canHost(req.user) }), 'Reading quiz class settings');

exports.listMine = handle((req) => classes.listMine(req.user, req.query), 'Listing my quiz classes');
exports.create = handle((req) => classes.create(req.user, req.body), 'Creating a quiz class', { status: 201 });
exports.get = handle((req) => classes.get(req.user, req.params.id), 'Reading a quiz class');
exports.addEpisodes = handle((req) => require('../services/series').addEpisodes(req.user, req.params.id, req.body ?? {}), 'Adding episodes');
exports.save = handle((req) => classes.save(req.user, req.params.id, req.body), 'Saving a quiz class');
exports.remove = handle((req) => classes.remove(req.user, req.params.id), 'Deleting a quiz class');
exports.submit = handle((req) => classes.submit(req.user, req.params.id, req.body ?? {}), 'Submitting a quiz class');
exports.withdraw = handle((req) => classes.withdraw(req.user, req.params.id), 'Withdrawing a quiz class');
exports.fund = handle((req) => classes.fund(req.user, req.params.id), 'Paying quiz class rewards');
exports.contestants = handle((req) => classes.contestantsOf(req.user, req.params.id), 'Listing quiz class contestants');
exports.archive = handle((req) => classes.archive(req.user, req.params.id, true), 'Archiving a quiz class');
exports.unarchive = handle((req) => classes.archive(req.user, req.params.id, false), 'Unarchiving a quiz class');
exports.runAgain = handle((req) => classes.runAgain(req.user, req.params.id), 'Copying a quiz class', { status: 201 });
exports.cancel = handle((req) => classes.cancelByHost(req.user, req.params.id, req.body ?? {}), 'Cancelling a quiz class');

exports.browsePool = handle((req) => classes.browsePool(req.query), 'Browsing the question pool');
exports.poolTaxonomy = handle(() => classes.poolTaxonomy(), 'Reading the pool taxonomy');
exports.pickFromPool = handle((req) => classes.pickFromPool(req.body?.ids), 'Picking pool questions');
exports.checkImport = handle((req) => classes.checkImport(req.body?.rows), 'Checking imported questions');

/** Stores one picture (field "image") with the app's usual storage; a bad file answers 400. */
exports.receiveImage = (req, res, next) => {
  const { upload } = require('../../../utils/multerConfig');
  upload.single('image')(req, res, (error) => {
    if (error) return res.status(400).json({ success: false, message: 'Use a JPG or PNG picture up to 5 MB.', field: 'image' });
    return next();
  });
};
exports.uploadImage = handle(async (req) => {
  const file = req.file;
  if (!file) throw new LiveQuizError(400, 'Choose a picture to upload.', { field: 'image' });
  return { url: file.location || `/upload/${file.filename}` };
}, 'Uploading a quiz class picture', { status: 201 });
