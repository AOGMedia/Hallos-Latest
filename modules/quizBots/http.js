const { QuizBotError } = require('./errors');

/**
 * Wraps a controller action. Success answers { success: true, data }. A
 * QuizBotError answers its own status with { success: false, code, message,
 * ...details } so the quiz app can show the right screen. Anything else is
 * logged and answers a plain 500 that leaks nothing.
 */
const handle = (fn, what, { status = 200 } = {}) => async (req, res) => {
  try {
    return res.status(status).json({ success: true, data: await fn(req) });
  } catch (error) {
    if (error instanceof QuizBotError) {
      const retry = error.details?.retryAfterSeconds;
      if (retry) res.set('Retry-After', String(retry));
      return res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
        ...(error.details || {}),
      });
    }
    console.error(`[QuizBots] ${what} failed:`, error);
    return res.status(500).json({
      success: false,
      code: 'UNEXPECTED',
      message: 'We couldn’t start this game. Please try again.',
    });
  }
};

module.exports = { handle };
