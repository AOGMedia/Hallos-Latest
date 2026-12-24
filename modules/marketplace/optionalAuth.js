const jwt = require('jsonwebtoken');
const { isSuspended } = require('../../services/suspensionService');
const { isDeleted } = require('../../services/accountDeletionService');
const { isSessionEnded } = require('../../services/staffLoginService');

/**
 * For public pages: sets req.user when a valid sign-in comes with the request,
 * and otherwise carries on as a visitor (never answers 401). Same checks as
 * middleware/authMiddleware.js.
 */
module.exports = function optionalAuth(req, res, next) {
  let token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token && req.cookies && req.cookies.token) token = req.cookies.token;
  if (!token) return next();
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET_KEY);
    if (!isSuspended(decoded.id) && !isDeleted(decoded.id) && !isSessionEnded(decoded.id, decoded.iat, decoded.ts)) req.user = decoded;
  } catch {
    // Not signed in.
  }
  return next();
};
