/**
 * The buyer-paid Whop fee (see settings.js).
 *
 * The fee is grossed up so that, after Whop takes its percentage and fixed fee
 * from the total, the item's full price is left:
 *
 *     total = ceil((price + fixed) / (1 - percent))      fee = total - price
 *
 * All in minor units, rounded up, so Hallos never comes out a kobo short.
 */
const { setting } = require('./settings');
const { toMinor } = require('./money');

function rates(currency) {
  const c = String(currency || '').toUpperCase();
  if (!setting('whop_buyer_fee_enabled')) return { percent: 0, fixedMinor: 0 };
  if (c === 'NGN') return { percent: Number(setting('whop_buyer_fee_percent_ngn')) || 0, fixedMinor: toMinor(setting('whop_buyer_fee_fixed_ngn') || 0, 'NGN') };
  if (c === 'USD') return { percent: Number(setting('whop_buyer_fee_percent_usd')) || 0, fixedMinor: toMinor(setting('whop_buyer_fee_fixed_usd') || 0, 'USD') };
  return { percent: 0, fixedMinor: 0 };
}

/** { feeMinor, totalMinor, percent, fixedMinor } for a price in minor units. */
function buyerFee(priceMinor, currency, override) {
  const price = Math.max(0, Math.round(Number(priceMinor) || 0));
  const { percent, fixedMinor } = override || rates(currency);
  if (price === 0 || (percent <= 0 && fixedMinor <= 0)) return { feeMinor: 0, totalMinor: price, percent, fixedMinor };
  const share = Math.min(Math.max(percent, 0), 50) / 100;
  // Integer maths in basis points avoids float error in the division.
  const bps = Math.round(share * 10000);
  const totalMinor = Math.ceil(((price + fixedMinor) * 10000) / (10000 - bps));
  return { feeMinor: totalMinor - price, totalMinor, percent, fixedMinor };
}

module.exports = { buyerFee, rates };
