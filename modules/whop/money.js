/**
 * Money conversions between Hallos and Whop.
 *
 * Hallos keeps amounts as minor units (kobo, cents) wherever money is checked.
 * Whop takes and returns major units ("10.00" = ten dollars), as numbers,
 * strings or Money objects ({ amount: "10.00", currency, decimals }).
 * Everything here works on integers so no float drift reaches a comparison.
 */
const DECIMALS = { NGN: 2, USD: 2 };

const decimalsOf = (currency) => DECIMALS[String(currency || '').toUpperCase()] ?? 2;

/** A decimal string or number in major units → integer minor units, exactly. */
function majorToMinor(value, decimals = 2) {
  if (value === null || value === undefined || value === '') return null;
  const text = typeof value === 'number' ? value.toFixed(decimals) : String(value).trim();
  const match = text.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const [, sign, whole, frac = ''] = match;
  const padded = (frac + '0'.repeat(decimals)).slice(0, decimals);
  // Anything past the currency's decimals is rounded half up.
  const roundUp = frac.length > decimals && Number(frac[decimals]) >= 5 ? 1 : 0;
  const minor = Number(whole) * 10 ** decimals + Number(padded || 0) + roundUp;
  return sign ? -minor : minor;
}

/** Integer minor units → a Number in major units with exact decimals (for Whop requests). */
function minorToMajor(minor, decimals = 2) {
  return Number((Number(minor) / 10 ** decimals).toFixed(decimals));
}

/** Reads a Whop money field (number, string or Money object) as minor units. */
function readMoney(field, currency) {
  if (field && typeof field === 'object') {
    const decimals = Number.isInteger(field.decimals) ? field.decimals : decimalsOf(field.currency || currency);
    return majorToMinor(field.amount, decimals);
  }
  return majorToMinor(field, decimalsOf(currency));
}

/** Hallos amounts in major units (e.g. 1234.5 naira) → minor units, rounding to the nearest. */
const toMinor = (major, currency) => Math.round(Number(major) * 10 ** decimalsOf(currency));
const fromMinor = (minor, currency) => minorToMajor(minor, decimalsOf(currency));

module.exports = { majorToMinor, minorToMajor, readMoney, toMinor, fromMinor, decimalsOf };
