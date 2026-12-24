const sequelize = require('../../../config/db');
const input = require('../rules/input');
const { MarketError, notFound } = require('../errors');
const { timings } = require('../settings');
const { feeOn } = require('../rules/money');
const notify = require('../notify');
const { settleOrder, restock, reload } = require('./settlement');
const { assertId } = require('./offers');
const { addDays } = require('./buying');
const { select, one, run, iso, num, orderOf, ordersOf, addEvent, addMessage, vendorByUser } = require('./store');

async function myVendor(user) {
  const v = await vendorByUser(user.id);
  if (!v) throw new MarketError(404, 'You haven’t opened a store yet.');
  return v;
}

const mineLocked = async (v, orderId, transaction) => {
  assertId(orderId, 'That order');
  const o = await one('SELECT * FROM marketplace_orders WHERE id = :orderId AND vendor_id = :vendorId FOR UPDATE', { orderId, vendorId: v.id }, transaction);
  if (!o) throw notFound('That order');
  return o;
};

async function list(user) {
  const v = await myVendor(user);
  const rows = await select('SELECT * FROM marketplace_orders WHERE vendor_id = :id ORDER BY created_at DESC LIMIT 300', { id: v.id });
  return { items: await ordersOf(rows, 'seller') };
}

/**
 * The seller's next step. `ship` (physical, from to_deliver) → shipped.
 * `deliver` (from to_deliver or shipped; digital needs the download link) →
 * delivered, and the buyer's confirm window starts.
 */
async function deliver(user, orderId, body) {
  const d = input.deliver(body ?? {});
  const v = await myVendor(user);
  const result = await sequelize.transaction(async (transaction) => {
    const o = await mineLocked(v, orderId, transaction);
    if (d.action === 'ship') {
      if (o.stage === 'shipped') return { o, kind: null }; // a retry
      if (o.offer_type !== 'physical') throw new MarketError(422, 'Only physical items are shipped. Mark it as delivered instead.', { field: 'action' });
      if (o.stage !== 'to_deliver') throw new MarketError(409, 'This order can’t be shipped now. Refresh to see where it is.');
      await run(
        `UPDATE marketplace_orders SET stage = 'shipped', shipped_at = NOW(), tracking = :tracking,
                seller_note = COALESCE(:note, seller_note), updated_at = NOW() WHERE id = :id`,
        { id: o.id, tracking: d.tracking, note: d.note },
        transaction
      );
      await addEvent(o.id, 'shipped', d.tracking ? `Shipped with tracking ${d.tracking}` : 'Shipped', transaction);
      return { o: await reload(o.id, transaction), kind: 'shipped' };
    }
    if (o.stage === 'delivered') return { o, kind: null }; // a retry
    if (!['to_deliver', 'shipped'].includes(o.stage)) throw new MarketError(409, 'This order can’t be marked delivered now. Refresh to see where it is.');
    const link = d.downloadUrl ?? o.download_url;
    if (o.offer_type === 'digital' && !link) throw new MarketError(422, 'Add the download link for the buyer.', { field: 'downloadUrl' });
    const confirmBy = addDays(new Date(), timings().confirmDays[o.offer_type]);
    await run(
      `UPDATE marketplace_orders SET stage = 'delivered', delivered_at = NOW(), confirm_by = :confirmBy, download_url = :link,
              seller_note = COALESCE(:note, seller_note), updated_at = NOW() WHERE id = :id`,
      { id: o.id, confirmBy, link: link ?? null, note: d.note },
      transaction
    );
    const what = { digital: 'Download link sent', service: 'Marked done by the seller', physical: 'Marked delivered by the seller' }[o.offer_type];
    await addEvent(o.id, 'delivered', what, transaction);
    return { o: await reload(o.id, transaction), kind: 'delivered' };
  });
  if (result.kind) notify.order(result.kind, result.o);
  return orderOf(result.o, 'seller');
}

async function sendMessage(user, orderId, body) {
  const m = input.message(body ?? {});
  const v = await myVendor(user);
  const o = await sequelize.transaction(async (transaction) => {
    const row = await mineLocked(v, orderId, transaction);
    if (!['problem', 'with_hallos'].includes(row.stage) || row.decision_outcome) throw new MarketError(409, 'This conversation is closed.');
    await addMessage(row.id, 'seller', user.id, m, transaction);
    return row;
  });
  notify.order('message_to_buyer', o);
  return orderOf(await one('SELECT * FROM marketplace_orders WHERE id = :id', { id: o.id }), 'seller');
}

/** The seller can't deliver: the buyer gets everything back at once, and the stock returns. */
async function cancel(user, orderId, body) {
  const reason = input.reason(body?.reason, 5);
  const v = await myVendor(user);
  const result = await sequelize.transaction(async (transaction) => {
    const o = await mineLocked(v, orderId, transaction);
    if (o.stage === 'cancelled') return { o, changed: false }; // a retry
    if (!['to_deliver', 'shipped'].includes(o.stage)) throw new MarketError(409, 'Once it’s delivered, the buyer or Hallos decides what happens to the money.');
    await settleOrder(o, { outcome: 'refund' }, transaction);
    await restock(o, transaction);
    await run("UPDATE marketplace_orders SET stage = 'cancelled', cancel_reason = :reason, updated_at = NOW() WHERE id = :id", { id: o.id, reason }, transaction);
    await addEvent(o.id, 'cancelled', 'Seller cancelled; the buyer was refunded in full', transaction);
    return { o: await reload(o.id, transaction), changed: true };
  });
  if (result.changed) notify.order('cancelled_by_seller', result.o);
  return orderOf(result.o, 'seller');
}

/** Why held money is still held. */
const HOLD = { to_deliver: 'to_deliver', shipped: 'to_deliver', delivered: 'confirming', problem: 'problem', with_hallos: 'with_hallos' };

/**
 * What the seller has earned (released to their wallet, after fees), what is
 * still held and why, per currency, plus the orders holding money and recent
 * releases. Held amounts are shown after the fee they would cost.
 */
async function earnings(user) {
  const v = await myVendor(user);
  const rows = await select(
    `SELECT currency, stage, escrow_state, gross_minor, commission_percent, released_minor, fee_minor
       FROM marketplace_orders WHERE vendor_id = :id AND (escrow_state = 'held' OR released_minor > 0)`,
    { id: v.id }
  );
  const totals = new Map();
  const totalFor = (currency) => {
    if (!totals.has(currency)) totals.set(currency, { currency, releasedMinor: 0, feesMinor: 0, heldMinor: 0, held: { to_deliver: 0, confirming: 0, problem: 0, with_hallos: 0 } });
    return totals.get(currency);
  };
  for (const r of rows) {
    const t = totalFor(r.currency);
    if (r.escrow_state === 'held') {
      const net = num(r.gross_minor) - feeOn(num(r.gross_minor), r.commission_percent);
      const why = HOLD[r.stage];
      if (why) {
        t.held[why] += net;
        t.heldMinor += net;
      }
    } else {
      t.releasedMinor += num(r.released_minor) - num(r.fee_minor);
      t.feesMinor += num(r.fee_minor);
    }
  }
  const holding = await select("SELECT * FROM marketplace_orders WHERE vendor_id = :id AND escrow_state = 'held' ORDER BY created_at DESC LIMIT 50", { id: v.id });
  const released = await select(
    'SELECT id, offer_title, released_minor, fee_minor, currency, settled_at FROM marketplace_orders WHERE vendor_id = :id AND released_minor > 0 ORDER BY settled_at DESC LIMIT 20',
    { id: v.id }
  );
  return {
    totals: [...totals.values()],
    holding: await ordersOf(holding, 'seller'),
    released: released.map((r) => ({ orderId: r.id, title: r.offer_title, amountMinor: num(r.released_minor) - num(r.fee_minor), currency: r.currency, at: iso(r.settled_at) })),
  };
}

module.exports = { list, deliver, sendMessage, cancel, earnings };
