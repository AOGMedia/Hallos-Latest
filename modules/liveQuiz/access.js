const { getStaffAccess } = require('../../services/staffAccessService');
const { setting } = require('./settings');
const { LiveQuizError } = require('./errors');

/**
 * Who can host quiz classes. While "Quiz classes open to everyone" is off
 * (before launch, or paused), only staff can, so the team can try it for real.
 * Must run after authMiddleware.
 */
async function isStaff(user) {
  if (user.role === 'admin') return true;
  try {
    const access = await getStaffAccess(user.id);
    return access.permissions.length > 0;
  } catch (error) {
    console.error('[LiveQuiz] Staff check failed:', error.message);
    return false;
  }
}

async function canHost(user) {
  if (!user) return false;
  if (setting('enabled') === true) return true;
  return isStaff(user);
}

/** Express middleware: 403 unless this person can host. */
const requireHostAccess = async (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Authentication required' });
  if (await canHost(req.user)) return next();
  return res.status(403).json({ success: false, message: 'Quiz classes aren’t open yet. Check back soon.' });
};

const assertCanHost = async (user) => {
  if (!(await canHost(user))) throw new LiveQuizError(403, 'Quiz classes aren’t open yet. Check back soon.');
};

module.exports = { canHost, requireHostAccess, assertCanHost };
