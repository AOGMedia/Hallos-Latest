const { QueryTypes } = require('sequelize');
const sequelize = require('../../../config/db');
const { feeOn } = require('../rules/money');

/**
 * Reading marketplace rows and shaping them for the website and the admin app
 * (the shapes are in Hallos-Frontend and hallos-admin `features/marketplace/types.ts`).
 * Money stays in minor units; BIGINT columns come back as strings and are
 * turned into numbers here.
 */
const select = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
const one = async (sql, replacements, transaction) => (await select(sql, replacements, transaction))[0] ?? null;
const run = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction });

const num = (v) => (v === null || v === undefined ? null : Number(v));
const iso = (v) => (v ? new Date(v).toISOString() : null);
const images = (v) => (Array.isArray(v) ? v : []);

/** "Ada O.": first name and initial, what other people see. */
const shortName = (first, last) => [String(first ?? '').trim(), last ? `${String(last).trim()[0]}.` : ''].filter(Boolean).join(' ') || 'Hallos member';
const fullName = (first, last, email) => [first, last].filter(Boolean).join(' ').trim() || email || 'Hallos member';

// ---------- Stores ----------

const summary = (v) => ({ slug: v.slug, name: v.store_name, logoUrl: v.logo_url ?? null });

async function ratingOf(vendorId, transaction) {
  const row = await one(
    'SELECT COUNT(review_stars)::int AS count, AVG(review_stars)::float AS average FROM marketplace_orders WHERE vendor_id = :vendorId AND review_stars IS NOT NULL',
    { vendorId },
    transaction
  );
  return row?.count ? { average: Math.round(row.average * 10) / 10, count: row.count } : null;
}

async function offerCountOf(vendorId, transaction) {
  const row = await one('SELECT COUNT(*)::int AS n FROM marketplace_offers WHERE vendor_id = :vendorId AND active AND deleted_at IS NULL', { vendorId }, transaction);
  return row?.n ?? 0;
}

async function storeOf(v, transaction) {
  return {
    ...summary(v),
    description: v.description ?? '',
    country: v.country,
    offerCount: v.status === 'approved' && v.store_active ? await offerCountOf(v.id, transaction) : 0,
    rating: await ratingOf(v.id, transaction),
    createdAt: iso(v.created_at),
  };
}

async function vendorOf(v, transaction) {
  return {
    id: v.id,
    status: v.status,
    displayName: v.display_name,
    country: v.country,
    rejectionReason: v.status === 'rejected' || v.status === 'suspended' ? v.status_reason ?? null : null,
    store: { ...(await storeOf(v, transaction)), active: v.store_active },
    // Earnings land in the Hallos wallet and leave through the normal withdrawal, so nothing to set up here.
    payouts: { ready: true, action: null },
    createdAt: iso(v.created_at),
  };
}

const vendorByUser = (userId, transaction, lock = false) =>
  one(`SELECT * FROM marketplace_vendors WHERE user_id = :userId${lock ? ' FOR UPDATE' : ''}`, { userId }, transaction);

/** Open for business: approved and not closed by the seller. */
const isOpen = (v) => v && v.status === 'approved' && v.store_active;

// ---------- Offers ----------

const card = (o, v) => ({
  id: o.id,
  title: o.title,
  type: o.type,
  priceMinor: num(o.price_minor),
  currency: o.currency,
  imageUrl: images(o.images)[0] ?? null,
  stock: num(o.stock),
  store: summary(v ?? { slug: o.vendor_slug, store_name: o.vendor_store_name, logo_url: o.vendor_logo_url }),
});

const ownOffer = (o, v) => ({
  ...card(o, v),
  images: images(o.images),
  description: o.description ?? '',
  active: o.active,
  sold: o.sold,
  createdAt: iso(o.created_at),
  updatedAt: iso(o.updated_at),
});

/** Offers joined to their store, for public lists (column names match `card`). */
const OFFER_WITH_STORE = `
  SELECT o.*, v.slug AS vendor_slug, v.store_name AS vendor_store_name, v.logo_url AS vendor_logo_url
    FROM marketplace_offers o JOIN marketplace_vendors v ON v.id = o.vendor_id`;
const LIVE = "o.active AND o.deleted_at IS NULL AND v.status = 'approved' AND v.store_active";

// ---------- Orders ----------

async function messagesOf(orderId, transaction) {
  const rows = await select('SELECT id, sender, text, photos, created_at FROM marketplace_order_messages WHERE order_id = :orderId ORDER BY created_at', { orderId }, transaction);
  return rows.map((m) => ({ id: m.id, from: m.sender, text: m.text, photos: images(m.photos), at: iso(m.created_at) }));
}

async function eventsOf(orderId, transaction) {
  const rows = await select('SELECT id, kind, text, created_at FROM marketplace_order_events WHERE order_id = :orderId ORDER BY created_at', { orderId }, transaction);
  return rows.map((e) => ({ id: e.id, kind: e.kind, text: e.text, at: iso(e.created_at) }));
}

const addEvent = (orderId, kind, text, transaction) =>
  run('INSERT INTO marketplace_order_events (order_id, kind, text) VALUES (:orderId, :kind, :text)', { orderId, kind, text: String(text).slice(0, 300) }, transaction);

const addMessage = (orderId, sender, userId, { text, photos = [] }, transaction) =>
  run('INSERT INTO marketplace_order_messages (order_id, sender, user_id, text, photos) VALUES (:orderId, :sender, :userId, :text, CAST(:photos AS JSONB))', {
    orderId, sender, userId: userId ?? null, text, photos: JSON.stringify(photos),
  }, transaction);

/** A buyer's record on the marketplace, for sellers and staff. */
async function buyerRecord(buyerId, transaction) {
  const row = await one(
    `SELECT u.firstname, u.lastname, u.email, u."createdAt" AS joined_at,
            (SELECT COUNT(*)::int FROM marketplace_orders WHERE buyer_id = u.id) AS orders,
            (SELECT COUNT(*)::int FROM marketplace_orders WHERE buyer_id = u.id AND problem_reason IS NOT NULL) AS problems
       FROM "Users" u WHERE u.id = :buyerId`,
    { buyerId },
    transaction
  );
  return row;
}

/**
 * One order as the website shows it. `as`: 'buyer' or 'seller' (sellers also
 * see who bought, with their record). `withVendor` saves a lookup when known.
 */
async function orderOf(o, as, { vendor, transaction } = {}) {
  const v = vendor ?? (await one('SELECT slug, store_name, logo_url FROM marketplace_vendors WHERE id = :id', { id: o.vendor_id }, transaction));
  const gross = num(o.gross_minor);
  const out = {
    id: o.id,
    reference: o.reference,
    offer: { id: o.offer_id, title: o.offer_title, type: o.offer_type, imageUrl: o.offer_image ?? null },
    store: summary(v),
    currency: o.currency,
    quantity: o.quantity,
    grossMinor: gross,
    sellerNetMinor: gross - feeOn(gross, o.commission_percent),
    stage: o.stage,
    escrow: {
      state: o.escrow_state,
      feeMinor: num(o.fee_minor),
      releasedMinor: num(o.released_minor),
      refundedMinor: num(o.refunded_minor),
      settledAt: iso(o.settled_at),
    },
    delivery: {
      deliverBy: iso(o.deliver_by),
      shippedAt: iso(o.shipped_at),
      deliveredAt: iso(o.delivered_at),
      confirmBy: iso(o.confirm_by),
      tracking: o.tracking ?? null,
      note: o.seller_note ?? null,
      download: o.offer_type === 'digital' && o.download_url ? { opens: o.download_opens, lastOpenedAt: iso(o.download_last_opened_at) } : null,
    },
    problem: o.problem_reason
      ? { reason: o.problem_reason, openedAt: iso(o.problem_opened_at), replyBy: iso(o.reply_by), messages: await messagesOf(o.id, transaction) }
      : null,
    review: o.review_stars ? { stars: o.review_stars, tags: images(o.review_tags), comment: o.review_comment ?? null, createdAt: iso(o.reviewed_at) } : null,
    decision: o.decision_outcome
      ? { outcome: o.decision_outcome, refundMinor: num(o.refunded_minor), releaseMinor: num(o.released_minor), note: o.decision_note ?? '', decidedAt: iso(o.decided_at) }
      : null,
    createdAt: iso(o.created_at),
    paidAt: iso(o.paid_at),
  };
  if (as === 'seller') {
    const b = await buyerRecord(o.buyer_id, transaction);
    out.buyer = { id: o.buyer_id, name: shortName(b?.firstname, b?.lastname), orders: b?.orders ?? 0, problems: b?.problems ?? 0 };
  }
  return out;
}

const ordersOf = (rows, as, transaction) => Promise.all(rows.map((o) => orderOf(o, as, { transaction })));

module.exports = {
  select, one, run, num, iso, shortName, fullName,
  summary, storeOf, vendorOf, vendorByUser, isOpen, ratingOf,
  card, ownOffer, OFFER_WITH_STORE, LIVE,
  orderOf, ordersOf, messagesOf, eventsOf, addEvent, addMessage, buyerRecord,
};
