const sequelize = require('../../../config/db');
const input = require('../rules/input');
const { MarketError, notFound } = require('../errors');
const { assertCanUse, canUse } = require('../access');
const notify = require('../notify');
const { setting, timings } = require('../settings');
const { select, one, run, iso, shortName, vendorOf, vendorByUser, storeOf, card, OFFER_WITH_STORE, LIVE } = require('./store');

/** The person's own store, or 404 if they never applied (the website shows the apply form). */
async function mine(user) {
  const v = await vendorByUser(user.id);
  if (!v) throw new MarketError(404, 'You haven’t opened a store yet.');
  return vendorOf(v);
}

/** A slug no other store has: "lagos-prints", then "lagos-prints-2", ... */
async function freeSlug(name, transaction, exceptId = null) {
  const base = input.slugify(name);
  const taken = await select(
    "SELECT lower(slug) AS slug FROM marketplace_vendors WHERE (lower(slug) = :base OR lower(slug) LIKE :pattern) AND (CAST(:exceptId AS UUID) IS NULL OR id <> CAST(:exceptId AS UUID))",
    { base, pattern: `${base}-%`, exceptId },
    transaction
  );
  const used = new Set(taken.map((r) => r.slug));
  if (!used.has(base)) return base;
  for (let n = 2; n < 10000; n += 1) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${Date.now().toString(36)}`;
}

/** Applies to sell. A rejected applicant can apply again; anyone else already has a store. */
async function apply(user, body) {
  await assertCanUse(user);
  const a = input.application(body);
  const v = await sequelize.transaction(async (transaction) => {
    const existing = await vendorByUser(user.id, transaction, true);
    if (existing && existing.status !== 'rejected') throw new MarketError(409, 'You already have a store.');
    if (existing) {
      await run(
        `UPDATE marketplace_vendors SET status = 'pending', status_reason = NULL, status_changed_at = NULL, display_name = :name, store_name = :name,
                country = :country, description = :description, applied_at = NOW(), updated_at = NOW() WHERE id = :id`,
        { id: existing.id, name: a.displayName, country: a.country, description: a.description },
        transaction
      );
      await run("INSERT INTO marketplace_vendor_events (vendor_id, action, by_user_id) VALUES (:id, 'applied', :userId)", { id: existing.id, userId: user.id }, transaction);
      return vendorByUser(user.id, transaction);
    }
    const slug = await freeSlug(a.displayName, transaction);
    const row = await one(
      `INSERT INTO marketplace_vendors (user_id, display_name, country, slug, store_name, description)
       VALUES (:userId, :name, :country, :slug, :name, :description) RETURNING *`,
      { userId: user.id, name: a.displayName, country: a.country, slug, description: a.description },
      transaction
    );
    await run("INSERT INTO marketplace_vendor_events (vendor_id, action, by_user_id) VALUES (:id, 'applied', :userId)", { id: row.id, userId: user.id }, transaction);
    return row;
  }).catch((error) => {
    // Two applications sent at once: the second meets the unique user (or slug) index.
    if (error?.original?.code === '23505') throw new MarketError(409, 'You already have a store.');
    throw error;
  });
  notify.staff('marketplace.store_applied', { title: `New store application: ${v.store_name}`, lines: [v.description || 'No description given.'], path: `/marketplace/stores/${v.id}` });
  return vendorOf(v);
}

/** The seller edits their name or store (name, about, logo, open or closed). The address (slug) never changes. */
async function update(user, body) {
  const u = input.vendorUpdate(body);
  const v = await vendorByUser(user.id);
  if (!v) throw new MarketError(404, 'You haven’t opened a store yet.');
  const sets = [];
  const replacements = { id: v.id };
  const map = { displayName: 'display_name', storeName: 'store_name', description: 'description', logoUrl: 'logo_url', storeActive: 'store_active' };
  for (const [key, column] of Object.entries(map)) {
    if (u[key] !== undefined) {
      sets.push(`${column} = :${key}`);
      replacements[key] = u[key];
    }
  }
  if (sets.length) await run(`UPDATE marketplace_vendors SET ${sets.join(', ')}, updated_at = NOW() WHERE id = :id`, replacements);
  return vendorOf(await vendorByUser(user.id));
}

/** A store's public page: the store, its live offers and what buyers said. */
async function publicStore(user, slug) {
  if (!(await canUse(user))) throw notFound('That store');
  const v = await one("SELECT * FROM marketplace_vendors WHERE lower(slug) = lower(:slug) AND status = 'approved' AND store_active", { slug: String(slug ?? '').slice(0, 80) });
  if (!v) throw notFound('That store');
  const offers = await select(`${OFFER_WITH_STORE} WHERE o.vendor_id = :id AND ${LIVE} ORDER BY o.created_at DESC LIMIT 100`, { id: v.id });
  const reviews = await select(
    `SELECT o.id, o.review_stars, o.review_tags, o.review_comment, o.reviewed_at, o.offer_title, u.firstname, u.lastname
       FROM marketplace_orders o LEFT JOIN "Users" u ON u.id = o.buyer_id
      WHERE o.vendor_id = :id AND o.review_stars IS NOT NULL ORDER BY o.reviewed_at DESC LIMIT 20`,
    { id: v.id }
  );
  return {
    store: await storeOf(v),
    offers: offers.map((o) => card(o)),
    reviews: reviews.map((r) => ({
      id: r.id,
      stars: r.review_stars,
      tags: Array.isArray(r.review_tags) ? r.review_tags : [],
      comment: r.review_comment ?? null,
      buyerName: shortName(r.firstname, r.lastname),
      offerTitle: r.offer_title,
      createdAt: iso(r.reviewed_at),
    })),
  };
}

/** Settings the website needs, and the signed-in person's seller state. Never throws for visitors. */
async function config(user) {
  const v = user ? await vendorByUser(user.id) : null;
  return {
    enabled: await canUse(user),
    commissionPercent: Number(setting('commission_percent')),
    timings: timings(),
    countries: input.COUNTRIES,
    seller: v ? { status: v.status } : null,
  };
}

/**
 * Earnings go to the person's Hallos wallet and leave through the normal
 * withdrawal, so there is nothing to set up (payouts.action is always null).
 * Kept so the website's call never fails: it just goes back where it came from.
 */
async function onboarding(user, body) {
  await mine(user);
  const back = typeof body?.returnUrl === 'string' && body.returnUrl.startsWith('/') && !body.returnUrl.startsWith('//') ? body.returnUrl : '/dashboard/store';
  return { url: back };
}

module.exports = { mine, apply, update, publicStore, config, onboarding };
