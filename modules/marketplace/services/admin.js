const sequelize = require('../../../config/db');
const input = require('../rules/input');
const { MarketError, notFound } = require('../errors');
const { setting } = require('../settings');
const { settle } = require('../rules/money');
const notify = require('../notify');
const { settleOrder, reload } = require('./settlement');
const { assertId } = require('./offers');
const { select, one, run, num, iso, fullName, card, messagesOf, eventsOf, addEvent, addMessage } = require('./store');

/**
 * Staff screens (hallos-admin features/marketplace): store applications and
 * held payments waiting on a decision. Permissions are checked by the routes;
 * every change is in the staff action log (it covers /api/admin/...).
 */

const paging = (query, max = 50) => {
  const page = Math.max(1, Math.min(10_000, Number.parseInt(query.page, 10) || 1));
  const limit = Math.max(1, Math.min(max, Number.parseInt(query.limit, 10) || 20));
  return { page, limit, offset: (page - 1) * limit };
};
const pagination = ({ page, limit }, total) => ({ page, limit, total, totalPages: Math.ceil(total / limit) });
const like = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// ---------- Stores ----------

const STORE_STATUSES = ['pending', 'approved', 'rejected', 'suspended'];

const STORE_SELECT = `
  SELECT v.*, u.firstname, u.lastname, u.email, u."createdAt" AS joined_at,
         (SELECT COUNT(*)::int FROM marketplace_offers o WHERE o.vendor_id = v.id AND o.active AND o.deleted_at IS NULL) AS published,
         (SELECT COUNT(*)::int FROM marketplace_orders r WHERE r.vendor_id = v.id) AS order_count
    FROM marketplace_vendors v LEFT JOIN "Users" u ON u.id = v.user_id`;

const adminStore = (r) => ({
  id: r.id,
  slug: r.slug,
  name: r.store_name,
  logoUrl: r.logo_url ?? null,
  country: r.country,
  status: r.status,
  owner: { id: r.user_id, firstname: r.firstname ?? null, lastname: r.lastname ?? null, email: r.email ?? '', avatarUrl: null, joinedAt: iso(r.joined_at) },
  // Published offers only sell while the store is approved.
  activeOffers: r.status === 'approved' ? r.published : 0,
  orders: r.order_count,
  appliedAt: iso(r.applied_at),
  statusReason: r.status_reason ?? null,
  statusChangedAt: iso(r.status_changed_at),
});

async function stores(query = {}) {
  const p = paging(query);
  const where = ['TRUE'];
  const replacements = { limit: p.limit, offset: p.offset };
  if (STORE_STATUSES.includes(query.status)) {
    where.push('v.status = :status');
    replacements.status = query.status;
  }
  const q = input.text(query.search).slice(0, 80);
  if (q) {
    where.push("(v.store_name ILIKE :q OR v.display_name ILIKE :q OR u.email ILIKE :q OR CONCAT_WS(' ', u.firstname, u.lastname) ILIKE :q)");
    replacements.q = like(q);
  }
  // Applications: oldest first (first come, first served). Everything else: latest change first.
  const order = query.status === 'pending' ? 'v.applied_at ASC' : 'COALESCE(v.status_changed_at, v.applied_at) DESC';
  const [{ n }] = await select(`SELECT COUNT(*)::int AS n FROM marketplace_vendors v LEFT JOIN "Users" u ON u.id = v.user_id WHERE ${where.join(' AND ')}`, replacements);
  const rows = await select(`${STORE_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT :limit OFFSET :offset`, replacements);
  return { stores: rows.map(adminStore), pagination: pagination(p, n) };
}

async function storeCounts() {
  const rows = await select('SELECT status, COUNT(*)::int AS n FROM marketplace_vendors GROUP BY status');
  const counts = { pending: 0, approved: 0, suspended: 0, rejected: 0 };
  for (const r of rows) counts[r.status] = r.n;
  return counts;
}

async function store(id) {
  assertId(id, 'That store');
  const r = await one(`${STORE_SELECT} WHERE v.id = :id`, { id });
  if (!r) throw notFound('That store');
  const [sales, offers, history] = await Promise.all([
    select('SELECT currency, SUM(gross_minor)::bigint AS amount FROM marketplace_orders WHERE vendor_id = :id GROUP BY currency ORDER BY currency DESC', { id }),
    select('SELECT * FROM marketplace_offers WHERE vendor_id = :id AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200', { id }),
    select(
      `SELECT e.id, e.action, e.reason, e.created_at, e.by_user_id, v.user_id AS owner_id, u.firstname, u.lastname, u.email
         FROM marketplace_vendor_events e JOIN marketplace_vendors v ON v.id = e.vendor_id LEFT JOIN "Users" u ON u.id = e.by_user_id
        WHERE e.vendor_id = :id ORDER BY e.created_at DESC LIMIT 100`,
      { id }
    ),
  ]);
  return {
    ...adminStore(r),
    description: r.description || null,
    sales: sales.map((s) => ({ currency: s.currency, amountMinor: num(s.amount) })),
    offers: offers.map((o) => {
      const c = card(o, r);
      return { id: c.id, title: c.title, type: c.type, priceMinor: c.priceMinor, currency: c.currency, imageUrl: c.imageUrl, active: o.active, stock: c.stock, sold: o.sold };
    }),
    history: history.map((h) => ({
      id: h.id,
      action: h.action,
      reason: h.reason ?? null,
      // The seller's own actions (applying) show no staff name.
      by: h.by_user_id && h.by_user_id !== h.owner_id ? fullName(h.firstname, h.lastname, h.email) : null,
      at: iso(h.created_at),
    })),
  };
}

/** One status change, only from the status staff saw (anything else is a 409: someone got there first). */
const MOVES = {
  approve: { from: 'pending', to: 'approved', action: 'approved', notice: 'approved', needsReason: false },
  reject: { from: 'pending', to: 'rejected', action: 'rejected', notice: 'rejected', needsReason: true },
  suspend: { from: 'approved', to: 'suspended', action: 'suspended', notice: 'suspended', needsReason: true },
  reinstate: { from: 'suspended', to: 'approved', action: 'reinstated', notice: 'reinstated', needsReason: true },
};

async function moveStore(staff, id, move, body = {}) {
  assertId(id, 'That store');
  const m = MOVES[move];
  const reason = m.needsReason ? input.reason(body.reason, 3) : null;
  const v = await sequelize.transaction(async (transaction) => {
    const row = await one(
      `UPDATE marketplace_vendors SET status = :to, status_reason = :reason, status_changed_at = NOW(), updated_at = NOW()
        WHERE id = :id AND status = :from RETURNING *`,
      { id, to: m.to, from: m.from, reason },
      transaction
    );
    if (!row) {
      const exists = await one('SELECT status FROM marketplace_vendors WHERE id = :id', { id }, transaction);
      if (!exists) throw notFound('That store');
      throw new MarketError(409, `This store is ${exists.status} now. Refresh to see the latest.`);
    }
    await run('INSERT INTO marketplace_vendor_events (vendor_id, action, reason, by_user_id) VALUES (:id, :action, :reason, :by)', { id, action: m.action, reason, by: staff.id }, transaction);
    return row;
  });
  notify.store(m.notice, v);
  return null;
}

// ---------- Held payments waiting on staff ----------

const CASE_VIEWS = {
  open: "o.stage = 'with_hallos' AND o.decision_outcome IS NULL",
  problem: "o.stage = 'with_hallos' AND o.decision_outcome IS NULL AND o.hallos_reason = 'problem'",
  no_answer: "o.stage = 'with_hallos' AND o.decision_outcome IS NULL AND o.hallos_reason = 'no_answer'",
  decided: 'o.decision_outcome IS NOT NULL',
};
const TIMELINE_KINDS = new Set(['paid', 'shipped', 'delivered', 'download', 'reminder', 'problem', 'window_ended', 'decided']);

const CASE_SELECT = `
  SELECT o.*, v.store_name,
         b.firstname AS b_first, b.lastname AS b_last, b.email AS b_email, b."createdAt" AS b_joined,
         s.firstname AS s_first, s.lastname AS s_last, s.email AS s_email, s."createdAt" AS s_joined,
         d.firstname AS d_first, d.lastname AS d_last, d.email AS d_email,
         (SELECT COUNT(*)::int FROM marketplace_orders x WHERE x.buyer_id = o.buyer_id) AS b_orders,
         (SELECT COUNT(*)::int FROM marketplace_orders x WHERE x.buyer_id = o.buyer_id AND x.problem_reason IS NOT NULL AND x.id <> o.id) AS b_problems,
         (SELECT COUNT(*)::int FROM marketplace_orders x WHERE x.vendor_id = o.vendor_id) AS s_orders,
         (SELECT COUNT(*)::int FROM marketplace_orders x WHERE x.vendor_id = o.vendor_id AND x.problem_reason IS NOT NULL AND x.id <> o.id) AS s_problems
    FROM marketplace_orders o
    JOIN marketplace_vendors v ON v.id = o.vendor_id
    LEFT JOIN "Users" b ON b.id = o.buyer_id
    LEFT JOIN "Users" s ON s.id = o.seller_id
    LEFT JOIN "Users" d ON d.id = o.decided_by`;

const DAY = 24 * 60 * 60 * 1000;
const decideByOf = (o) => (o.sent_to_hallos_at ? new Date(new Date(o.sent_to_hallos_at).getTime() + Number(setting('decide_days')) * DAY).toISOString() : null);

const adminCase = (o) => ({
  id: o.id,
  reference: o.reference,
  offer: { id: o.offer_id, title: o.offer_title, type: o.offer_type, imageUrl: o.offer_image ?? null },
  store: { id: o.vendor_id, name: o.store_name },
  buyer: { id: o.buyer_id, name: fullName(o.b_first, o.b_last, o.b_email), avatarUrl: null, joinedAt: iso(o.b_joined), orders: o.b_orders, problems: o.b_problems },
  seller: { id: o.seller_id, name: fullName(o.s_first, o.s_last, o.s_email), avatarUrl: null, joinedAt: iso(o.s_joined), orders: o.s_orders, problems: o.s_problems },
  currency: o.currency,
  grossMinor: num(o.gross_minor),
  commissionPercent: Number(o.commission_percent),
  kind: o.hallos_reason,
  reason: o.problem_reason ?? null,
  openedAt: iso(o.sent_to_hallos_at),
  decideBy: decideByOf(o),
  decision: o.decision_outcome
    ? {
      outcome: o.decision_outcome, refundMinor: num(o.refunded_minor), releaseMinor: num(o.released_minor), feeMinor: num(o.fee_minor),
      note: o.decision_note ?? '', by: fullName(o.d_first, o.d_last, o.d_email), at: iso(o.decided_at),
    }
    : null,
});

async function cases(query = {}) {
  const p = paging(query);
  const view = CASE_VIEWS[query.view] ? query.view : 'open';
  const where = ['o.hallos_reason IS NOT NULL', CASE_VIEWS[view]];
  const replacements = { limit: p.limit, offset: p.offset };
  const q = input.text(query.search).slice(0, 80);
  if (q) {
    where.push("(o.reference ILIKE :q OR o.offer_title ILIKE :q OR v.store_name ILIKE :q OR CONCAT_WS(' ', b.firstname, b.lastname) ILIKE :q)");
    replacements.q = like(q);
  }
  // Open: the one due soonest first (deadline = arrival + a fixed number of days). Decided: newest decision first.
  const order = view === 'decided' ? 'o.decided_at DESC' : 'o.sent_to_hallos_at ASC';
  const from = `FROM marketplace_orders o JOIN marketplace_vendors v ON v.id = o.vendor_id LEFT JOIN "Users" b ON b.id = o.buyer_id WHERE ${where.join(' AND ')}`;
  const [{ n }] = await select(`SELECT COUNT(*)::int AS n ${from}`, replacements);
  const rows = await select(`${CASE_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT :limit OFFSET :offset`, replacements);
  return { cases: rows.map(adminCase), pagination: pagination(p, n) };
}

async function caseCounts() {
  const open = CASE_VIEWS.open.replace(/o\./g, '');
  const [c] = await select(
    `SELECT COUNT(*)::int AS open,
            COUNT(*) FILTER (WHERE hallos_reason = 'problem')::int AS problem,
            COUNT(*) FILTER (WHERE hallos_reason = 'no_answer')::int AS no_answer,
            COUNT(*) FILTER (WHERE sent_to_hallos_at + make_interval(days => :days) < NOW() + INTERVAL '1 day')::int AS due_today,
            MIN(sent_to_hallos_at) AS oldest
       FROM marketplace_orders WHERE hallos_reason IS NOT NULL AND ${open}`,
    { days: Number(setting('decide_days')) }
  );
  const held = await select(`SELECT currency, SUM(gross_minor)::bigint AS amount FROM marketplace_orders WHERE hallos_reason IS NOT NULL AND ${open} GROUP BY currency ORDER BY currency DESC`);
  return {
    open: c.open, problem: c.problem, no_answer: c.no_answer, dueToday: c.due_today,
    held: held.map((h) => ({ currency: h.currency, amountMinor: num(h.amount) })),
    oldestOpenedAt: iso(c.oldest),
  };
}

async function caseDetail(id) {
  assertId(id, 'That case');
  const o = await one(`${CASE_SELECT} WHERE o.id = :id AND o.hallos_reason IS NOT NULL`, { id });
  if (!o) throw notFound('That case');
  const [messages, events] = await Promise.all([messagesOf(o.id), eventsOf(o.id)]);
  return {
    ...adminCase(o),
    messages,
    timeline: events.filter((e) => TIMELINE_KINDS.has(e.kind)),
    delivery: { tracking: o.tracking ?? null, deliveredAt: iso(o.delivered_at), downloadOpens: o.offer_type === 'digital' ? o.download_opens : null },
  };
}

const OUTCOMES = ['release', 'refund', 'split'];

/** Releases, refunds or splits the held money. One decision per order: a second one is a 409. */
async function decide(staff, id, body = {}) {
  assertId(id, 'That case');
  const outcome = body.outcome;
  if (!OUTCOMES.includes(outcome)) throw new MarketError(422, 'Choose release, refund or split.', { field: 'outcome' });
  const note = input.text(body.note);
  if (note.length < 10) throw new MarketError(422, 'Write a short reason both sides can read.', { field: 'note' });
  if (note.length > 1000) throw new MarketError(422, 'Keep the reason under 1000 characters.', { field: 'note' });
  const refundMinor = outcome === 'split' ? Number(body.refundMinor) : 0;

  const o = await sequelize.transaction(async (transaction) => {
    const row = await one('SELECT * FROM marketplace_orders WHERE id = :id AND hallos_reason IS NOT NULL FOR UPDATE', { id }, transaction);
    if (!row) throw notFound('That case');
    if (row.decision_outcome) throw new MarketError(409, 'This case was already decided. Refresh to see the decision.');
    if (row.stage !== 'with_hallos' || row.escrow_state !== 'held') throw new MarketError(409, 'This order was settled another way (for example, the buyer confirmed). Refresh to see it.');
    if (!settle(Number(row.gross_minor), row.commission_percent, outcome, refundMinor)) {
      throw new MarketError(422, 'For a split, the refund must be more than 0 and less than the full amount.', { field: 'refundMinor' });
    }
    await settleOrder(row, { outcome, refundMinor }, transaction);
    await run(
      `UPDATE marketplace_orders SET stage = :stage, decision_outcome = :outcome, decision_note = :note, decided_by = :by, decided_at = NOW(), updated_at = NOW()
        WHERE id = :id`,
      { id, stage: outcome === 'release' ? 'complete' : 'refunded', outcome, note, by: staff.id },
      transaction
    );
    await addMessage(id, 'hallos', staff.id, { text: note, photos: [] }, transaction);
    const after = await reload(id, transaction);
    const amounts = { release: 'Released to the seller', refund: 'Refunded to the buyer in full', split: `Split: ${notify.money(after.refunded_minor, after.currency)} back to the buyer, the rest to the seller` };
    await addEvent(id, 'decided', amounts[outcome], transaction);
    return after;
  });
  notify.order('decided_buyer', o);
  notify.order('decided_seller', o);
  return null;
}

module.exports = {
  stores, storeCounts, store,
  approve: (staff, id) => moveStore(staff, id, 'approve'),
  reject: (staff, id, body) => moveStore(staff, id, 'reject', body),
  suspend: (staff, id, body) => moveStore(staff, id, 'suspend', body),
  reinstate: (staff, id, body) => moveStore(staff, id, 'reinstate', body),
  cases, caseCounts, caseDetail, decide,
};
