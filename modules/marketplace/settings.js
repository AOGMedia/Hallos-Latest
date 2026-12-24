const settings = require('../../services/platformSettingsService');

/**
 * Everything about the marketplace staff can change without a redeploy, shown
 * as the "Marketplace" group on the admin Settings page. Times apply to orders
 * paid from the moment they change; orders already paid keep their deadlines.
 */
const GROUP = {
  key: 'marketplace',
  label: 'Marketplace',
  description: 'The Hallos fee, and how long sellers, buyers and staff have at each step of an order.',
};

const days = (key, label, defaultValue, help) => ({
  key, label, type: 'number', unit: 'days', integer: true, min: 1, max: 60, default: () => defaultValue, ...(help ? { help } : {}),
});

const DEFINITIONS = [
  {
    key: 'marketplace_enabled', label: 'Marketplace open to everyone', type: 'switch', default: () => false,
    help: 'Off: only staff can open stores and buy, so the team can try it for real. Turn on at launch, or off to pause new orders instantly. Orders already paid carry on.',
  },
  {
    key: 'marketplace_commission_percent', label: 'Hallos fee', type: 'percent', min: 0, max: 50, default: () => 5,
    help: 'Taken only from what is released to the seller. A full refund costs the buyer nothing.',
  },
  days('marketplace_deliver_days_digital', 'Time to deliver a digital item', 1, 'After this the buyer can cancel and get their money back at once.'),
  days('marketplace_deliver_days_service', 'Time to deliver a service', 3),
  days('marketplace_deliver_days_physical', 'Time to ship a physical item', 7),
  days('marketplace_confirm_days_digital', 'Time for the buyer to confirm a digital item', 2, 'After delivery. If the buyer doesn’t answer, the order goes to staff. Money is never released automatically.'),
  days('marketplace_confirm_days_service', 'Time for the buyer to confirm a service', 3),
  days('marketplace_confirm_days_physical', 'Time for the buyer to confirm a physical item', 5),
  days('marketplace_reply_days', 'Time for the seller to answer a problem', 3, 'After this the order goes to staff, who decide.'),
  {
    key: 'marketplace_new_seller_orders', label: 'Orders that count as a new seller’s first', type: 'number', unit: 'orders', integer: true, min: 0, max: 100, default: () => 5,
    help: 'A seller gets extra time to deliver on these. 0 turns it off.',
  },
  { key: 'marketplace_new_seller_extra_days', label: 'Extra time for a new seller', type: 'number', unit: 'days', integer: true, min: 0, max: 30, default: () => 3 },
  { key: 'marketplace_decide_days', label: 'Staff target for deciding a held payment', type: 'number', unit: 'days', integer: true, min: 1, max: 30, default: () => 2 },
  { key: 'marketplace_max_quantity', label: 'Most of one item in a single order', type: 'number', unit: 'items', integer: true, min: 1, max: 100, default: () => 10 },
];

// Never stops the server from booting: if this fails, only the marketplace is affected.
let registered = false;
try {
  settings.register(GROUP, DEFINITIONS);
  registered = true;
} catch (error) {
  console.error('⚠️ Marketplace settings could not be registered; the marketplace stays unavailable:', error.message);
}

/** The current value of one of the settings above (name without the marketplace_ prefix). */
const setting = (name) => settings.get(`marketplace_${name}`);

const TYPES = ['digital', 'service', 'physical'];

/** Deadlines and the fee, read once per request. */
function timings() {
  const per = (prefix) => Object.fromEntries(TYPES.map((t) => [t, Number(setting(`${prefix}_${t}`))]));
  return {
    deliverDays: per('deliver_days'),
    confirmDays: per('confirm_days'),
    replyDays: Number(setting('reply_days')),
    newSeller: { orders: Number(setting('new_seller_orders')), extraDays: Number(setting('new_seller_extra_days')) },
  };
}

module.exports = { setting, timings, isRegistered: () => registered };
