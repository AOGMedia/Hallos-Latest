/**
 * The one error type the quiz module throws on purpose. `status` is the HTTP
 * status to answer with, `message` is shown to people as is, and `field` (when
 * set) names the input it is about, so a form can point at it.
 */
class LiveQuizError extends Error {
  constructor(status, message, { field, details } = {}) {
    super(message);
    this.name = 'LiveQuizError';
    this.status = status;
    this.field = field ?? null;
    this.details = details ?? null;
  }
}

const unavailable = () =>
  new LiveQuizError(503, 'Quiz classes are unavailable right now. Check the server logs.');

module.exports = { LiveQuizError, unavailable };
