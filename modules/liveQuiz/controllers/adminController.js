const { handle } = require('../http');
const taxonomy = require('../services/taxonomy');
const pool = require('../services/pool');
const poolImport = require('../services/poolImport');
const review = require('../services/review');
const { LiveQuizError } = require('../errors');

/**
 * Staff screens for quiz classes: the question pool and its taxonomy.
 * Thin on purpose: read the request, call a service, send the result.
 */
const LEVEL_BY_PATH = { categories: 'category', subjects: 'subject', topics: 'topic' };
const levelOf = (req) => {
  const level = LEVEL_BY_PATH[req.params.level];
  if (!level) throw new LiveQuizError(404, 'Not found.');
  return level;
};

exports.taxonomy = handle(() => taxonomy.tree(), 'Reading the taxonomy');
exports.createLevel = handle(
  (req) => taxonomy.create(levelOf(req), { parentId: req.body?.parentId, name: req.body?.name }),
  'Creating a taxonomy entry',
  { status: 201 }
);
exports.renameLevel = handle((req) => taxonomy.rename(levelOf(req), req.params.id, { name: req.body?.name }), 'Renaming a taxonomy entry');
exports.deleteLevel = handle((req) => taxonomy.remove(levelOf(req), req.params.id), 'Deleting a taxonomy entry');

exports.listQuestions = handle((req) => pool.list(req.query), 'Listing pool questions');
exports.getQuestion = handle((req) => pool.get(req.params.id), 'Reading a pool question');
exports.createQuestion = handle((req) => pool.create(req.body, req.user), 'Adding a pool question', { status: 201 });
exports.updateQuestion = handle((req) => pool.update(req.params.id, req.body, req.user), 'Editing a pool question');
exports.setQuestionActive = handle((req) => pool.setActive(req.params.id, req.body?.active, req.user), 'Switching a pool question');

exports.previewImport = handle((req) => poolImport.preview(req.body?.rows), 'Previewing a pool import');
exports.commitImport = handle((req) => poolImport.commit(req.body?.rows, req.user), 'Importing pool questions');

exports.listClasses = handle((req) => review.list(req.query), 'Listing quiz classes');
exports.getClass = handle((req) => review.detail(req.params.id), 'Reading a quiz class');
exports.approveClass = handle((req) => review.approve(req.user, req.params.id, req.body ?? {}), 'Approving a quiz class');
exports.requestClassChanges = handle((req) => review.requestChanges(req.user, req.params.id, req.body ?? {}), 'Asking for quiz class changes');
exports.rejectClass = handle((req) => review.reject(req.user, req.params.id, req.body ?? {}), 'Rejecting a quiz class');
exports.retryRefund = handle((req) => require('../services/refunds').retry(req.params.id), 'Retrying a quiz class refund');
exports.liveNow = handle(() => require('../services/oversight').liveNow(), 'Reading live quizzes');
exports.endLive = handle((req) => require('../services/oversight').endLive(req.user, req.params.id), 'Ending a live quiz');
exports.cancelLive = handle((req) => require('../services/oversight').cancelLive(req.user, req.params.id, req.body ?? {}), 'Cancelling a live quiz');
exports.runMoneyCheck = handle(() => require('../services/moneyCheck').runCheck(), 'Running the quiz money check');
exports.retryPayout = handle((req) => require('../services/payouts').retry(req.params.id), 'Retrying a quiz payout');
exports.cancelClass = handle((req) => review.cancelByStaff(req.user, req.params.id, req.body ?? {}), 'Cancelling a quiz class');
