/**
 * Gifts in the quiz room, priced in points (Morgan Points by default). The
 * codes and animations match the class room's gifts, so people recognise them,
 * but the prices and the money flow are the quiz module's own.
 *
 * The sender pays the points at the day's point value in naira or dollars; the
 * host gets their share at once (admin setting, 80% by default) and the rest is
 * Hallos's fee.
 */
const QUIZ_GIFTS = [
  { code: 'spark', name: 'Spark', emoji: '⭐', animation: 'pop', points: 0.1 },
  { code: 'love', name: 'Love', emoji: '❤️', animation: 'heartbeat', points: 0.2 },
  { code: 'rose', name: 'Rose', emoji: '🌹', animation: 'bloom', points: 0.3 },
  { code: 'champion', name: 'Champion', emoji: '🏆', animation: 'bounce', points: 0.5 },
  { code: 'rocket', name: 'Rocket', emoji: '🚀', animation: 'fly', points: 1 },
  { code: 'diamond', name: 'Diamond', emoji: '💎', animation: 'shine', points: 2.5 },
  { code: 'crown', name: 'Crown', emoji: '👑', animation: 'crown', points: 5 },
];

const giftByCode = (code) => QUIZ_GIFTS.find((g) => g.code === code) ?? null;

/** What a gift costs in one currency, in minor units (never below 1). */
const priceMinor = (gift, minorPerPoint) => Math.max(1, Math.round(gift.points * minorPerPoint));

/** The host's part of a payment, in minor units (rounded down: the fee keeps the remainder). */
const hostShareMinor = (amountMinor, percent) => Math.floor((amountMinor * Math.min(100, Math.max(0, Number(percent) || 0))) / 100);

/** Which wallet pays: the quiz's currency first, then the other one. */
const payOrder = (quizCurrency) => (quizCurrency === 'USD' ? ['USD', 'NGN'] : ['NGN', 'USD']);

/** A clean idempotency key (the browser makes one per tap), or null. */
const cleanKey = (key) => (typeof key === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(key) ? key : null);

/** The host's "your own amount" gift to a player. */
const CUSTOM_CODE = 'custom';
const CUSTOM_MIN_POINTS = 1;

/** A typed amount of points: a number from 1 up to `max`, at most 2 decimals; otherwise null. */
function cleanPoints(value, max) {
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const rounded = Math.round(n * 100) / 100;
  if (rounded !== n || rounded < CUSTOM_MIN_POINTS || rounded > max) return null;
  return rounded;
}

module.exports = { QUIZ_GIFTS, giftByCode, priceMinor, hostShareMinor, payOrder, cleanKey, CUSTOM_CODE, CUSTOM_MIN_POINTS, cleanPoints };
