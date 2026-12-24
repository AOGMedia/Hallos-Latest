/**
 * The one error type the marketplace throws on purpose. `status` is the HTTP
 * status to answer with, `message` is shown to people as is, `field` (when set)
 * names the input it is about, and `details` carries data the screen needs
 * (for example the shortfall when a wallet is short).
 */
class MarketError extends Error {
  constructor(status, message, { field, details } = {}) {
    super(message);
    this.name = 'MarketError';
    this.status = status;
    this.field = field ?? null;
    this.details = details ?? null;
  }
}

const unavailable = () => new MarketError(503, 'The marketplace is unavailable right now. Please try again later.');
const notFound = (what = 'That') => new MarketError(404, `${what} doesn’t exist or isn’t available.`);

module.exports = { MarketError, unavailable, notFound };
