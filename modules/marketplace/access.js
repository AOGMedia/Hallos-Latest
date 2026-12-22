const { getStaffAccess } = require('../../services/staffAccessService');
const { setting } = require('./settings');
const { MarketError } = require('./errors');

/**
 * While "Marketplace open to everyone" is off (before launch, or paused), only
 * staff can open stores and buy, so the team can try it for real. Browsing
 * follows the same rule: visitors see an empty marketplace until it opens.
 */
async function isStaff(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  try {
    return (await getStaffAccess(user.id)).permissions.length > 0;
  } catch (error) {
    console.error('[Marketplace] Staff check failed:', error.message);
    return false;
  }
}

async function canUse(user) {
  if (setting('enabled') === true) return true;
  return isStaff(user);
}

const assertCanUse = async (user) => {
  if (!(await canUse(user))) throw new MarketError(403, 'The marketplace isn’t open yet. Check back soon.');
};

module.exports = { canUse, assertCanUse };
