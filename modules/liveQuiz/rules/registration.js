const { LiveQuizError } = require('../errors');
const { pointsToMinor } = require('./quizClass');

/**
 * Who can register for a quiz class, and how they pay. Pure: no database, no
 * clock (callers pass `now`), so every rule is unit tested.
 */

const METHODS = ['free', 'wallet', 'card'];
const CURRENCIES = ['NGN', 'USD'];
/** Stripe won't take a card payment under $0.50. */
const STRIPE_MIN_MINOR = 50;

const bad = (field, message) => new LiveQuizError(400, message, { field });

/**
 * What the contestant asked for. A free quiz is always 'free'; a paid one needs
 * 'wallet' or 'card' and a currency to pay in.
 */
function cleanRegisterInput(body, { pricePoints }) {
  const input = body && typeof body === 'object' ? body : {};
  const teamId = typeof input.teamId === 'string' && input.teamId ? input.teamId : null;
  const teamToken = typeof input.teamToken === 'string' && input.teamToken ? input.teamToken.slice(0, 64) : null;
  if (!(Number(pricePoints) > 0)) return { method: 'free', currency: null, teamId, teamToken };

  const method = input.method;
  if (method !== 'wallet' && method !== 'card') throw bad('method', 'Choose how to pay: your wallet or a card.');
  const currency = input.currency;
  if (!CURRENCIES.includes(currency)) throw bad('currency', 'Choose naira or dollars.');
  return { method, currency, teamId, teamToken };
}

/** The entry fee in minor units of `currency` (kobo or cents). */
function feeFor(pricePoints, minorPerPoint) {
  return pointsToMinor(Number(pricePoints), minorPerPoint);
}

/**
 * Why this person can't register now, or null if they can.
 *   episode       { status, startsAt, maxContestants, kind, hostId }
 *   userId        the person registering
 *   confirmed     confirmed registrations so far
 *   team          the chosen team ({ id, cap }) or null
 *   teamConfirmed confirmed registrations in that team
 */
function registrationBlock({ episode, userId, confirmed, team, teamConfirmed = 0, now }) {
  if (episode.status === 'live') return 'This quiz has already started.';
  if (episode.status === 'ended') return 'This quiz has ended.';
  if (episode.status === 'cancelled') return 'This quiz was cancelled.';
  if (episode.status !== 'open') return 'This quiz isn’t open for registration.';
  if (!episode.startsAt || new Date(episode.startsAt).getTime() <= now.getTime()) return 'This quiz has already started.';
  if (episode.hostId === userId) return 'You’re the host of this quiz, so you can’t register for it.';
  if (confirmed >= episode.maxContestants) return 'This quiz is full.';
  if (episode.kind === 'competition') {
    if (!team) return 'Choose a team to join.';
    if (team.cap != null && teamConfirmed >= team.cap) return 'That team is full. Choose another one.';
  }
  return null;
}

/** Why this card payment can't be taken, or null. */
function cardProblem({ currency, amountMinor }) {
  if (currency === 'USD' && amountMinor < STRIPE_MIN_MINOR) {
    return 'Card payments in dollars start at $0.50. Pay from your wallet, or pay in naira.';
  }
  return null;
}

/** The gateway that takes card payments in this currency. */
const gatewayFor = (currency) => (currency === 'USD' ? 'stripe' : 'paystack');

module.exports = { METHODS, CURRENCIES, STRIPE_MIN_MINOR, cleanRegisterInput, feeFor, registrationBlock, cardProblem, gatewayFor };
