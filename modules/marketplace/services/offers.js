const input = require('../rules/input');
const { MarketError, notFound } = require('../errors');
const { canUse } = require('../access');
const { setting } = require('../settings');
const { select, one, run, card, ownOffer, storeOf, vendorByUser, isOpen, OFFER_WITH_STORE, LIVE } = require('./store');

const PAGE_SIZE = 24;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const assertId = (id, what) => {
  if (!UUID.test(String(id ?? ''))) throw notFound(what);
  return id;
};

// ---------- Public ----------

/** Live offers of open stores, newest first. Empty for everyone but staff while the marketplace is closed. */
async function browse(user, query = {}) {
  const page = Math.max(1, Math.min(500, Number.parseInt(query.page, 10) || 1));
  if (!(await canUse(user))) return { items: [], pagination: { page, totalPages: 0, total: 0 } };
  const q = input.text(query.q).slice(0, 80);
  const type = input.TYPES.includes(query.type) ? query.type : null;
  const where = [LIVE];
  const replacements = { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE };
  if (q) {
    where.push('(o.title ILIKE :q OR o.description ILIKE :q OR v.store_name ILIKE :q)');
    replacements.q = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  }
  if (type) {
    where.push('o.type = :type');
    replacements.type = type;
  }
  const [count] = await select(`SELECT COUNT(*)::int AS n FROM marketplace_offers o JOIN marketplace_vendors v ON v.id = o.vendor_id WHERE ${where.join(' AND ')}`, replacements);
  const rows = await select(`${OFFER_WITH_STORE} WHERE ${where.join(' AND ')} ORDER BY o.created_at DESC LIMIT :limit OFFSET :offset`, replacements);
  const total = count?.n ?? 0;
  return { items: rows.map((o) => card(o)), pagination: { page, totalPages: Math.ceil(total / PAGE_SIZE), total } };
}

/** Can this person buy it now, and how many. */
function purchaseOf(o, v, user) {
  const maxQ = Number(setting('max_quantity'));
  const stock = o.stock === null ? null : Number(o.stock);
  let reason = null;
  if (user && v.user_id === user.id) reason = 'own_offer';
  else if (!isOpen(v)) reason = 'store_closed';
  else if (!o.active || o.deleted_at) reason = 'unavailable';
  else if (stock === 0) reason = 'sold_out';
  return { canBuy: !reason, reason, maxQuantity: Math.max(0, stock === null ? maxQ : Math.min(stock, maxQ)) };
}

/** One offer's page. Sellers can also open their own drafts (to preview them). */
async function page(user, offerId) {
  assertId(offerId, 'That offer');
  const o = await one('SELECT * FROM marketplace_offers WHERE id = :offerId AND deleted_at IS NULL', { offerId });
  const v = o && (await one('SELECT * FROM marketplace_vendors WHERE id = :id', { id: o.vendor_id }));
  if (!o || !v) throw notFound('That offer');
  const own = user && v.user_id === user.id;
  if (!own && (!(await canUse(user)) || !o.active || !isOpen(v))) throw notFound('That offer');
  const store = await storeOf(v);
  return {
    ...card(o, v),
    images: Array.isArray(o.images) ? o.images : [],
    description: o.description ?? '',
    store,
    purchase: purchaseOf(o, v, user),
  };
}

// ---------- The seller's own offers ----------

async function myVendor(user) {
  const v = await vendorByUser(user.id);
  if (!v) throw new MarketError(404, 'You haven’t opened a store yet.');
  return v;
}

async function mine(user) {
  const v = await myVendor(user);
  const rows = await select('SELECT * FROM marketplace_offers WHERE vendor_id = :id AND deleted_at IS NULL ORDER BY updated_at DESC', { id: v.id });
  return { items: rows.map((o) => ownOffer(o, v)) };
}

/** Publishing needs an approved store and at least one photo. */
function checkPublish(v, offer) {
  if (!offer.active) return;
  if (v.status !== 'approved') throw new MarketError(403, 'You can publish once your store is approved. Save it as a draft for now.', { field: 'active' });
  if (!offer.images.length) throw new MarketError(422, 'Add at least one photo to publish.', { field: 'images' });
}

async function create(user, body) {
  const v = await myVendor(user);
  if (v.status === 'rejected' || v.status === 'suspended') throw new MarketError(403, 'Your store can’t add offers right now.');
  const offer = input.offer(body);
  checkPublish(v, offer);
  const row = await one(
    `INSERT INTO marketplace_offers (vendor_id, title, description, type, price_minor, currency, stock, images, active)
     VALUES (:vendorId, :title, :description, :type, :priceMinor, :currency, :stock, CAST(:images AS JSONB), :active) RETURNING *`,
    { vendorId: v.id, ...offer, images: JSON.stringify(offer.images) }
  );
  return ownOffer(row, v);
}

async function update(user, offerId, body) {
  assertId(offerId, 'That offer');
  const v = await myVendor(user);
  const current = await one('SELECT * FROM marketplace_offers WHERE id = :offerId AND vendor_id = :vendorId AND deleted_at IS NULL', { offerId, vendorId: v.id });
  if (!current) throw notFound('That offer');
  const changes = input.offer(body, { partial: true });
  const merged = {
    title: current.title, description: current.description, type: current.type, priceMinor: Number(current.price_minor),
    currency: current.currency, stock: current.stock === null ? null : Number(current.stock),
    images: Array.isArray(current.images) ? current.images : [], active: current.active,
    ...changes,
  };
  // Only a newly published offer needs the checks; switching off is always allowed.
  if (changes.active === true || (merged.active && changes.images !== undefined)) checkPublish(v, merged);
  const row = await one(
    `UPDATE marketplace_offers SET title = :title, description = :description, type = :type, price_minor = :priceMinor, currency = :currency,
            stock = :stock, images = CAST(:images AS JSONB), active = :active, updated_at = NOW()
      WHERE id = :offerId RETURNING *`,
    { offerId, ...merged, images: JSON.stringify(merged.images) }
  );
  return ownOffer(row, v);
}

/** Deletes an offer nobody bought; one with orders is only switched off and hidden (orders point at it). */
async function remove(user, offerId) {
  assertId(offerId, 'That offer');
  const v = await myVendor(user);
  const current = await one('SELECT id FROM marketplace_offers WHERE id = :offerId AND vendor_id = :vendorId AND deleted_at IS NULL', { offerId, vendorId: v.id });
  if (!current) throw notFound('That offer');
  const used = await one('SELECT 1 AS used FROM marketplace_orders WHERE offer_id = :offerId LIMIT 1', { offerId });
  if (used) await run('UPDATE marketplace_offers SET active = false, deleted_at = NOW(), updated_at = NOW() WHERE id = :offerId', { offerId });
  else await run('DELETE FROM marketplace_offers WHERE id = :offerId', { offerId });
  return null;
}

module.exports = { browse, page, purchaseOf, mine, create, update, remove, assertId };
