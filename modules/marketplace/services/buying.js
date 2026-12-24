const crypto = require('crypto');
const sequelize = require('../../../config/db');
const input = require('../rules/input');
const { MarketError, notFound } = require('../errors');
const { assertCanUse } = require('../access');
const { setting, timings } = require('../settings');
const notify = require('../notify');
// The existing wallet helpers (locked balance + wallet history row), shared with live quiz.
const wallet = require('../../liveQuiz/services/money');
const { settleOrder, restock, reload } = require('./settlement');
const { purchaseOf, assertId } = require('./offers');
const { select, one, run, orderOf, ordersOf, addEvent, addMessage } = require('./store');

const DAY = 24 * 60 * 60 * 1000;
const addDays = (date, days) => new Date(date.getTime() + days * DAY);
const walletName = (currency) => (currency === 'USD' ? 'dollar' : 'naira');

/** A short reference people can quote, e.g. MKT-7F3K2Q (no 0/O/1/I to misread). */
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const newReference = () => `MKT-${Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join('')}`;

function idempotencyKey(req) {
  const key = String(req.get?.('Idempotency-Key') ?? '').trim();
  if (!key || key.length > 100) throw new MarketError(400, 'Something went wrong with this request. Refresh and try again.');
  return key;
}

const mineLocked = async (user, orderId, transaction) => {
  assertId(orderId, 'That order');
  const o = await one('SELECT * FROM marketplace_orders WHERE id = :orderId AND buyer_id = :userId FOR UPDATE', { orderId, userId: user.id }, transaction);
  if (!o) throw notFound('That order');
  return o;
};

/**
 * Buys an offer from the wallet in the offer's currency. The money leaves the
 * wallet now and is held against the order until the buyer confirms (or staff
 * decide). One transaction: the offer row is locked (stock), the wallet row is
 * locked (balance), and the checkout key is unique per buyer, so a retried or
 * double-clicked checkout finds the first order instead of paying twice.
 */
async function checkout(user, offerId, body, key) {
  await assertCanUse(user);
  assertId(offerId, 'That offer');
  const quantity = input.quantity(body?.quantity, Number(setting('max_quantity')));

  const earlier = await one('SELECT * FROM marketplace_orders WHERE buyer_id = :userId AND checkout_key = :key', { userId: user.id, key });
  if (earlier) return { status: 'paid', order: await orderOf(earlier, 'buyer') };

  let order;
  try {
    order = await sequelize.transaction(async (transaction) => {
      const o = await one('SELECT * FROM marketplace_offers WHERE id = :offerId AND deleted_at IS NULL FOR UPDATE', { offerId }, transaction);
      if (!o) throw notFound('That offer');
      const v = await one('SELECT * FROM marketplace_vendors WHERE id = :id', { id: o.vendor_id }, transaction);
      const purchase = purchaseOf(o, v, user);
      if (purchase.reason === 'own_offer') throw new MarketError(403, 'You can’t buy your own offer.');
      if (purchase.reason === 'sold_out') throw new MarketError(409, 'This just sold out.');
      if (purchase.reason) throw new MarketError(409, 'This isn’t available right now.');
      if (quantity > purchase.maxQuantity) throw new MarketError(409, `Only ${purchase.maxQuantity} left.`, { field: 'quantity' });

      const id = crypto.randomUUID();
      const gross = Number(o.price_minor) * quantity;
      const paid = await wallet.debit({
        userId: user.id, currency: o.currency, amountMinor: gross, reference: `MKTPAY-${id}`,
        description: `Marketplace order: ${String(o.title).slice(0, 120)}`, metadata: { kind: 'marketplace_payment', orderId: id, offerId },
      }, transaction);
      if (!paid.ok) {
        throw new MarketError(402, `Your ${walletName(o.currency)} wallet doesn’t have enough for this.`, {
          details: { amountMinor: gross, balanceMinor: paid.balanceMinor, shortfallMinor: paid.shortfallMinor, currency: o.currency },
        });
      }

      // New sellers get extra time to deliver on their first few orders.
      const t = timings();
      const [{ n: earlierOrders }] = await select('SELECT COUNT(*)::int AS n FROM marketplace_orders WHERE vendor_id = :id', { id: v.id }, transaction);
      const extra = earlierOrders < t.newSeller.orders ? t.newSeller.extraDays : 0;
      const now = new Date();
      let reference = newReference();
      while (await one('SELECT 1 AS taken FROM marketplace_orders WHERE reference = :reference', { reference }, transaction)) reference = newReference();

      const row = await one(
        `INSERT INTO marketplace_orders (id, reference, buyer_id, vendor_id, seller_id, offer_id, offer_title, offer_type, offer_image, currency,
                quantity, unit_minor, gross_minor, commission_percent, stage, checkout_key, deliver_by, paid_at)
         VALUES (:id, :reference, :buyerId, :vendorId, :sellerId, :offerId, :title, :type, :image, :currency,
                 :quantity, :unit, :gross, :percent, 'to_deliver', :key, :deliverBy, :now) RETURNING *`,
        {
          id, reference, buyerId: user.id, vendorId: v.id, sellerId: v.user_id, offerId, title: o.title, type: o.type,
          image: (Array.isArray(o.images) && o.images[0]) || null, currency: o.currency, quantity, unit: Number(o.price_minor), gross,
          percent: Number(setting('commission_percent')), key, deliverBy: addDays(now, t.deliverDays[o.type] + extra), now,
        },
        transaction
      );
      await run('INSERT INTO marketplace_money (order_id, kind, user_id, amount_minor, currency, reference) VALUES (:id, \'hold\', :userId, :gross, :currency, :reference)', {
        id, userId: user.id, gross, currency: o.currency, reference: `MKTPAY-${id}`,
      }, transaction);
      await run('UPDATE marketplace_offers SET stock = CASE WHEN stock IS NULL THEN NULL ELSE stock - :quantity END, sold = sold + :quantity, updated_at = NOW() WHERE id = :offerId', { quantity, offerId }, transaction);
      await addEvent(id, 'paid', `Paid ${notify.money(gross, o.currency)} from the ${walletName(o.currency)} wallet`, transaction);
      return row;
    });
  } catch (error) {
    // The same checkout sent twice at once: the second meets the unique key and returns the first order.
    if (error?.original?.code === '23505') {
      const first = await one('SELECT * FROM marketplace_orders WHERE buyer_id = :userId AND checkout_key = :key', { userId: user.id, key });
      if (first) return { status: 'paid', order: await orderOf(first, 'buyer') };
    }
    throw error;
  }
  notify.order('paid_seller', order);
  return { status: 'paid', order: await orderOf(order, 'buyer') };
}

async function listMine(user) {
  const rows = await select('SELECT * FROM marketplace_orders WHERE buyer_id = :userId ORDER BY created_at DESC LIMIT 200', { userId: user.id });
  return { items: await ordersOf(rows, 'buyer') };
}

async function get(user, orderId) {
  assertId(orderId, 'That order');
  const o = await one('SELECT * FROM marketplace_orders WHERE id = :orderId AND buyer_id = :userId', { orderId, userId: user.id });
  if (!o) throw notFound('That order');
  return orderOf(o, 'buyer');
}

const UNDECIDED = (o) => o.escrow_state === 'held' && !o.decision_outcome;

/** "I got it": the seller is paid (minus the fee), with an optional rating for the store. */
async function confirm(user, orderId, body) {
  const review = input.review(body ?? {});
  const result = await sequelize.transaction(async (transaction) => {
    const o = await mineLocked(user, orderId, transaction);
    // Already confirmed (a retry after a lost response): answer with the order as it is.
    if (o.stage === 'complete' && o.escrow_state === 'released' && !o.decision_outcome) return { o, changed: false };
    if (!['shipped', 'delivered', 'problem', 'with_hallos'].includes(o.stage) || !UNDECIDED(o)) {
      throw new MarketError(409, 'This order can’t be confirmed now. Refresh to see where it is.');
    }
    await settleOrder(o, { outcome: 'release' }, transaction);
    await run(
      `UPDATE marketplace_orders SET stage = 'complete', review_stars = :stars, review_tags = CAST(:tags AS JSONB), review_comment = :comment,
              reviewed_at = CASE WHEN CAST(:stars AS INTEGER) IS NULL THEN NULL ELSE NOW() END, updated_at = NOW() WHERE id = :id`,
      { id: o.id, stars: review?.stars ?? null, tags: JSON.stringify(review?.tags ?? []), comment: review?.comment ?? null },
      transaction
    );
    await addEvent(o.id, 'confirmed', review ? `Buyer confirmed and rated it ${review.stars} of 5` : 'Buyer confirmed they got it', transaction);
    return { o: await reload(o.id, transaction), changed: true };
  });
  if (result.changed) notify.order('confirmed', result.o);
  return orderOf(result.o, 'buyer');
}

/** Reports a problem. The money stays held; the seller has a few days to answer, then staff decide. */
async function reportProblem(user, orderId, body) {
  const p = input.problem(body ?? {});
  const o = await sequelize.transaction(async (transaction) => {
    const row = await mineLocked(user, orderId, transaction);
    const silent = row.stage === 'with_hallos' && !row.problem_reason;
    if (!(['shipped', 'delivered'].includes(row.stage) || silent) || !UNDECIDED(row)) {
      throw new MarketError(409, row.problem_reason ? 'You’ve already reported a problem with this order.' : 'You can’t report a problem on this order now.');
    }
    const replyBy = addDays(new Date(), timings().replyDays);
    // Already with staff (the buyer was silent): it stays there, now as a problem.
    await run(
      `UPDATE marketplace_orders SET stage = :stage, problem_reason = :reason, problem_opened_at = NOW(), reply_by = :replyBy,
              hallos_reason = CASE WHEN :silent THEN 'problem' ELSE hallos_reason END, updated_at = NOW() WHERE id = :id`,
      { id: row.id, stage: silent ? 'with_hallos' : 'problem', reason: p.reason, replyBy, silent },
      transaction
    );
    await addMessage(row.id, 'buyer', user.id, p, transaction);
    await addEvent(row.id, 'problem', `Buyer reported a problem${p.photos.length ? `, with ${p.photos.length} ${p.photos.length === 1 ? 'photo' : 'photos'}` : ''}`, transaction);
    return reload(row.id, transaction);
  });
  notify.order('problem', o);
  return orderOf(o, 'buyer');
}

/** Adds to the conversation while a problem is open or staff are deciding. */
async function sendMessage(user, orderId, body) {
  const m = input.message(body ?? {});
  const o = await sequelize.transaction(async (transaction) => {
    const row = await mineLocked(user, orderId, transaction);
    if (!['problem', 'with_hallos'].includes(row.stage) || row.decision_outcome) throw new MarketError(409, 'This conversation is closed.');
    await addMessage(row.id, 'buyer', user.id, m, transaction);
    return row;
  });
  notify.order('message_to_seller', o);
  return orderOf(await one('SELECT * FROM marketplace_orders WHERE id = :id', { id: o.id }), 'buyer');
}

/** The seller missed the delivery deadline: cancel and get everything back at once. */
async function cancelLate(user, orderId) {
  const result = await sequelize.transaction(async (transaction) => {
    const o = await mineLocked(user, orderId, transaction);
    if (o.stage === 'cancelled') return { o, changed: false }; // a retry
    if (o.stage !== 'to_deliver' || !o.deliver_by || new Date(o.deliver_by) > new Date()) {
      throw new MarketError(409, 'You can cancel once the seller misses the delivery date.');
    }
    await settleOrder(o, { outcome: 'refund' }, transaction);
    await restock(o, transaction);
    await run("UPDATE marketplace_orders SET stage = 'cancelled', cancel_reason = 'The seller didn’t deliver in time.', updated_at = NOW() WHERE id = :id", { id: o.id }, transaction);
    await addEvent(o.id, 'cancelled', 'Buyer cancelled after the seller missed the deadline; refunded in full', transaction);
    return { o: await reload(o.id, transaction), changed: true };
  });
  if (result.changed) notify.order('cancelled_by_buyer', result.o);
  return orderOf(result.o, 'buyer');
}

/** The digital download. Every open is recorded: staff use it as proof the buyer got it. */
async function openDownload(user, orderId) {
  const o = await sequelize.transaction(async (transaction) => {
    const row = await mineLocked(user, orderId, transaction);
    if (row.offer_type !== 'digital' || !row.download_url || row.stage === 'cancelled') throw new MarketError(404, 'There’s no download for this order yet.');
    await run('UPDATE marketplace_orders SET download_opens = download_opens + 1, download_last_opened_at = NOW() WHERE id = :id', { id: row.id }, transaction);
    if (row.download_opens === 0) await addEvent(row.id, 'download', 'Buyer opened the download', transaction);
    return row;
  });
  return { url: o.download_url };
}

module.exports = { idempotencyKey, checkout, listMine, get, confirm, reportProblem, sendMessage, cancelLate, openDownload, addDays };
