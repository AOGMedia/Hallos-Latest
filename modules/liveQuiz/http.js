const { LiveQuizError } = require('./errors');

/**
 * Wraps a controller action: success answers { success, data }, a LiveQuizError
 * answers its own status and message, anything else is logged and answers a
 * plain 500 that leaks nothing.
 */
const handle = (fn, what, { status = 200 } = {}) => async (req, res) => {
  try {
    return res.status(status).json({ success: true, data: await fn(req) });
  } catch (error) {
    if (error instanceof LiveQuizError) {
      return res.status(error.status).json({
        success: false,
        message: error.message,
        ...(error.field ? { field: error.field } : {}),
        ...(error.details ? { details: error.details } : {}),
      });
    }
    console.error(`[LiveQuiz] ${what} failed:`, error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

module.exports = { handle };
