const { MarketError } = require('./errors');
const { isReady } = require('./storage/ensureTables');

/**
 * Wraps a controller action. Success answers { success, data }; a MarketError
 * answers its own status and message; anything else is logged and answers a
 * plain 500 that leaks nothing. If the tables never got made, every action
 * answers 503 and nothing else in Hallos notices.
 */
const handle = (fn, what, { status = 200 } = {}) => async (req, res) => {
  if (!isReady()) {
    return res.status(503).json({ success: false, message: 'The marketplace is unavailable right now. Please try again later.' });
  }
  try {
    const data = await fn(req);
    if (status === 204) return res.status(204).end();
    return res.status(status).json({ success: true, data });
  } catch (error) {
    if (error instanceof MarketError) {
      return res.status(error.status).json({
        success: false,
        message: error.message,
        ...(error.field ? { field: error.field } : {}),
        ...(error.details ? { details: error.details } : {}),
      });
    }
    console.error(`[Marketplace] ${what} failed:`, error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

module.exports = { handle };
