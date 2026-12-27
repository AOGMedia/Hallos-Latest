const settings = require('../../services/platformSettingsService');

/**
 * The Whop processing fee the buyer pays on top of the price (owner's decision:
 * buyers cover it). Shown as the "Whop payments" group on the admin Settings
 * page. Only Whop checkouts add it; Paystack and Stripe prices don't change.
 *
 * Defaults follow Whop's published rates (December 2026): Nigerian bank transfer
 * and OPay 3.9% + $0.30; cards 2.7% + $0.30, +1.5% for international cards and
 * +1% when currencies are converted.
 */
const GROUP = {
  key: 'whop',
  label: 'Whop payments',
  description: 'The processing fee buyers pay when they check out with Whop. Applies to new checkouts.',
};

const DEFINITIONS = [
  {
    key: 'whop_buyer_fee_enabled', label: 'Buyers pay the Whop fee', type: 'switch', default: () => true,
    help: 'On: the fee below is added at checkout so the full price reaches Hallos. Off: Hallos absorbs Whop’s fee.',
  },
  {
    key: 'whop_buyer_fee_percent_ngn', label: 'Whop fee for naira payments', type: 'percent', min: 0, max: 20, default: () => 3.9,
    help: 'Whop’s Nigerian bank transfer and OPay rate is 3.9%.',
  },
  { key: 'whop_buyer_fee_fixed_ngn', label: 'Whop fixed fee for naira payments', type: 'money', currency: 'NGN', min: 0, max: 10000, default: () => 500, help: 'Whop charges $0.30 per payment; this is that amount in naira.' },
  {
    key: 'whop_buyer_fee_percent_usd', label: 'Whop fee for dollar payments', type: 'percent', min: 0, max: 20, default: () => 4.2,
    help: 'Cards: 2.7%, plus 1.5% for international cards.',
  },
  { key: 'whop_buyer_fee_fixed_usd', label: 'Whop fixed fee for dollar payments', type: 'money', currency: 'USD', min: 0, max: 10, default: () => 0.3 },
];

let registered = false;
try {
  settings.register(GROUP, DEFINITIONS);
  registered = true;
} catch (error) {
  console.error('⚠️ Whop fee settings could not be registered; Whop checkouts use the defaults:', error.message);
}

const DEFAULTS = Object.fromEntries(DEFINITIONS.map((d) => [d.key, d.default()]));

/** A setting's current value, or its default if settings aren't available. */
function setting(key) {
  if (!registered) return DEFAULTS[key];
  try {
    const value = settings.get(key);
    return value === undefined ? DEFAULTS[key] : value;
  } catch {
    return DEFAULTS[key];
  }
}

module.exports = { setting, GROUP, DEFINITIONS };
