const { MarketError } = require('../errors');

/**
 * Pure checks on what people send. No database here. Each returns a clean copy
 * or throws a MarketError that names the field, so a form can point at it.
 */
const TYPES = ['digital', 'service', 'physical'];
const CURRENCIES = ['NGN', 'USD'];
const MAX_IMAGES = 5;
const MAX_PHOTOS = 4;
const PROBLEM_REASONS = ['not_arrived', 'damaged', 'not_as_described', 'wrong_item', 'other'];
const COUNTRIES = [
  { code: 'NG', name: 'Nigeria' },
  { code: 'GH', name: 'Ghana' },
  { code: 'KE', name: 'Kenya' },
  { code: 'ZA', name: 'South Africa' },
  { code: 'US', name: 'United States' },
  { code: 'GB', name: 'United Kingdom' },
  { code: 'CA', name: 'Canada' },
];

const bad = (field, message) => new MarketError(422, message, { field });
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Trimmed text without control characters; '' when missing. */
const text = (value) => (typeof value === 'string' ? value.replace(CONTROL, '').trim() : '');

function requiredText(value, field, label, max, min = 1) {
  const clean = text(value);
  if (clean.length < min) throw bad(field, min > 1 ? `${label} needs at least ${min} characters.` : `Add ${label.toLowerCase()}.`);
  if (clean.length > max) throw bad(field, `${label} can be at most ${max} characters.`);
  return clean;
}

function optionalText(value, field, label, max) {
  if (value === null || value === undefined) return null;
  const clean = text(value);
  if (clean.length > max) throw bad(field, `${label} can be at most ${max} characters.`);
  return clean || null;
}

/** An uploaded file's address: https (plain http only outside production, for the local uploads folder). */
function url(value, field) {
  const clean = text(value);
  if (clean.length > 1000) throw bad(field, 'That picture link doesn’t look right. Upload it again.');
  try {
    const parsed = new URL(clean);
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && process.env.NODE_ENV !== 'production')) return parsed.toString();
  } catch {
    // falls through
  }
  throw bad(field, 'That picture link doesn’t look right. Upload it again.');
}

function photos(value, field, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw bad(field, 'Photos must be a list.');
  if (value.length > max) throw bad(field, `Add at most ${max} photos.`);
  return value.map((v) => url(v, field));
}

// ---------- Stores ----------

function slugify(name) {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return slug || 'store';
}

function country(value) {
  const code = text(value).toUpperCase();
  if (!COUNTRIES.some((c) => c.code === code)) throw bad('country', 'Pick the country your store is based in.');
  return code;
}

function application(body = {}) {
  return {
    displayName: requiredText(body.displayName, 'displayName', 'Store name', 80, 2),
    country: country(body.country),
    description: optionalText(body.description, 'description', 'About your store', 1000) ?? '',
  };
}

function vendorUpdate(body = {}) {
  const out = {};
  if (body.displayName !== undefined) out.displayName = requiredText(body.displayName, 'displayName', 'Your name', 80, 2);
  const s = body.store ?? {};
  if (s.name !== undefined) out.storeName = requiredText(s.name, 'store.name', 'Store name', 80, 2);
  if (s.description !== undefined) out.description = optionalText(s.description, 'store.description', 'About your store', 1000) ?? '';
  if (s.logoUrl !== undefined) out.logoUrl = s.logoUrl === null || s.logoUrl === '' ? null : url(s.logoUrl, 'store.logoUrl');
  if (s.active !== undefined) {
    if (typeof s.active !== 'boolean') throw bad('store.active', 'Choose open or closed.');
    out.storeActive = s.active;
  }
  return out;
}

// ---------- Offers ----------

function price(value) {
  if (!Number.isInteger(value) || value <= 0) throw bad('priceMinor', 'Set a price above zero.');
  if (value > 10_000_000_000) throw bad('priceMinor', 'That price is too high.');
  return value;
}

function stock(value) {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 1_000_000) throw bad('stock', 'Stock must be a whole number, or leave it unlimited.');
  return value;
}

/** A whole offer (create) or some of its fields (update). Publishing needs a photo. */
function offer(body = {}, { partial = false } = {}) {
  const out = {};
  const has = (key) => !partial || body[key] !== undefined;
  if (has('title')) out.title = requiredText(body.title, 'title', 'A title', 120, 3);
  if (has('description')) out.description = optionalText(body.description, 'description', 'The description', 2000) ?? '';
  if (has('type')) {
    if (!TYPES.includes(body.type)) throw bad('type', 'Choose digital, service or physical.');
    out.type = body.type;
  }
  if (has('priceMinor')) out.priceMinor = price(body.priceMinor);
  if (has('currency')) {
    if (!CURRENCIES.includes(body.currency)) throw bad('currency', 'Choose naira or dollars.');
    out.currency = body.currency;
  }
  if (has('stock')) out.stock = stock(body.stock ?? null);
  if (has('images')) out.images = photos(body.images ?? [], 'images', MAX_IMAGES);
  if (has('active')) {
    if (typeof body.active !== 'boolean') throw bad('active', 'Choose published or draft.');
    out.active = body.active;
  }
  return out;
}

// ---------- Orders ----------

function quantity(value, max) {
  const q = value === undefined ? 1 : value;
  if (!Number.isInteger(q) || q < 1) throw bad('quantity', 'Choose how many you want.');
  if (q > max) throw bad('quantity', `You can buy at most ${max} at once.`);
  return q;
}

function review(body = {}) {
  if (body.stars === null || body.stars === undefined) return null;
  if (!Number.isInteger(body.stars) || body.stars < 1 || body.stars > 5) throw bad('stars', 'Pick 1 to 5 stars.');
  const tags = Array.isArray(body.tags) ? body.tags.map(text).filter(Boolean).slice(0, 6).map((t) => t.slice(0, 30)) : [];
  return { stars: body.stars, tags, comment: optionalText(body.comment, 'comment', 'Your comment', 500) };
}

function problem(body = {}) {
  if (!PROBLEM_REASONS.includes(body.reason)) throw bad('reason', 'Choose what went wrong.');
  return { reason: body.reason, text: requiredText(body.text, 'text', 'What happened', 2000, 10), photos: photos(body.photos, 'photos', MAX_PHOTOS) };
}

function message(body = {}) {
  return { text: requiredText(body.text, 'text', 'Your message', 2000, 1), photos: photos(body.photos, 'photos', MAX_PHOTOS) };
}

function deliver(body = {}) {
  if (body.action === 'ship') {
    return { action: 'ship', tracking: optionalText(body.tracking, 'tracking', 'The tracking number', 80), note: optionalText(body.note, 'note', 'Your note', 1000) };
  }
  if (body.action === 'deliver') {
    let downloadUrl = null;
    if (body.downloadUrl !== undefined && body.downloadUrl !== null && body.downloadUrl !== '') {
      const clean = text(body.downloadUrl);
      let parsed = null;
      try {
        parsed = new URL(clean);
      } catch {
        // invalid
      }
      if (!parsed || parsed.protocol !== 'https:' || clean.length > 2000) throw bad('downloadUrl', 'Paste the full link, starting with https://');
      downloadUrl = parsed.toString();
    }
    return { action: 'deliver', note: optionalText(body.note, 'note', 'Your note', 1000), downloadUrl };
  }
  throw bad('action', 'Choose ship or deliver.');
}

function reason(value, min = 5) {
  return requiredText(value, 'reason', 'A reason', 1000, min);
}

module.exports = {
  TYPES, CURRENCIES, COUNTRIES, MAX_IMAGES, PROBLEM_REASONS,
  text, slugify, application, vendorUpdate, offer, quantity, review, problem, message, deliver, reason,
};
