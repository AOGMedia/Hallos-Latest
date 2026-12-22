/**
 * The money sums, pure. Amounts are integers in minor units (kobo, cents).
 * The fee is taken only from what is released to the seller, so a full refund
 * costs the buyer nothing and Hallos nothing is owed.
 */

/** Hallos's fee on an amount released to the seller (rounded to the nearest minor unit). */
const feeOn = (releaseMinor, percent) => Math.round((releaseMinor * Number(percent)) / 100);

/**
 * Where the held money goes for each outcome.
 *   release  everything to the seller, minus the fee
 *   refund   everything back to the buyer
 *   split    `refundMinor` back to the buyer, the rest to the seller minus its fee
 * Returns null for an impossible split (nothing or everything refunded).
 */
function settle(grossMinor, percent, outcome, refundMinor = 0) {
  let refund;
  if (outcome === 'release') refund = 0;
  else if (outcome === 'refund') refund = grossMinor;
  else if (outcome === 'split') {
    if (!Number.isInteger(refundMinor) || refundMinor <= 0 || refundMinor >= grossMinor) return null;
    refund = refundMinor;
  } else return null;
  const release = grossMinor - refund;
  const fee = feeOn(release, percent);
  return { refundMinor: refund, releaseMinor: release, feeMinor: fee, sellerMinor: release - fee };
}

module.exports = { feeOn, settle };
