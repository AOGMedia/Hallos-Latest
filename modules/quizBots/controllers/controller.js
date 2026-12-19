const { handle } = require('../http');
const { errors } = require('../errors');
const matches = require('../services/matches');
const { matchSummary } = require('../services/summary');
const quizRateLimiter = require('../../../middleware/quizRateLimiter');

/** Thin: read the request, call the service, answer. */

const opponents = handle(async (req) => {
  const list = matches.listOpponents();
  return {
    enabled: list.length > 0,
    opponents: list,
    limits: list.length ? await matches.limitsFor(req.user.id) : null,
    free: true,
  };
}, 'List AI players');

const start = handle(async (req) => {
  // A burst of taps can't hammer the start (the hourly limit is the real cap).
  const limit = await quizRateLimiter.checkLimit(`quiz:ratelimit:ai_start:${req.user.id}`, 6, 60);
  if (!limit.allowed) throw errors.tooFast();
  const { opponent, opponentKey, categoryId } = req.body || {};
  return matches.startMatch(req.user.id, { opponentKey: opponentKey || opponent, categoryId });
}, 'Start an AI game', { status: 201 });

const summary = handle((req) => matchSummary(req.params.id, req.user.id), 'AI game summary');

module.exports = { opponents, start, summary };
