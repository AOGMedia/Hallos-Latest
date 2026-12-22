const { settle } = require('../rules/money');
// The existing wallet helpers (locked balance + wallet history row), shared with live quiz.
const wallet = require('../../liveQuiz/services/money');
const { run, one } = require('./store');
const { MarketError } = require('../errors');

/**
 * Where an order's held money goes. The only code that releases or refunds,
 * shared by the buyer confirming, cancellations and staff decisions.
 *
 * Always inside the caller's transaction, after the caller locked the order
 * row (SELECT ... FOR UPDATE) and checked it is still held. Wallets are then
 * locked lowest user id first, so two settlements can never deadlock. Each
 * movement has its own ledger reference (MKTREL-, MKTREF-), unique in the
 * wallet ledger and in marketplace_money, so it can only happen once.
 */
const STATE = { release: 'released', refund: 'refunded', split: 'split' };

async function settleOrder(o, { outcome, refundMinor = 0 }, transaction) {
  if (o.escrow_state !== 'held') throw new MarketError(409, 'This order’s money has already been settled.');
  const gross = Number(o.gross_minor);
  const s = settle(gross, o.commission_percent, outcome, refundMinor);
  if (!s) throw new MarketError(422, 'Pick how much goes back to the buyer.', { field: 'refundMinor' });

  const title = String(o.offer_title).slice(0, 120);
  const moves = [
    s.sellerMinor > 0 && {
      userId: o.seller_id, amountMinor: s.sellerMinor, reference: `MKTREL-${o.id}`,
      description: `Marketplace sale: ${title}`, metadata: { kind: 'marketplace_release', orderId: o.id, feeMinor: s.feeMinor },
    },
    s.refundMinor > 0 && {
      userId: o.buyer_id, amountMinor: s.refundMinor, reference: `MKTREF-${o.id}`,
      description: `Marketplace refund: ${title}`, metadata: { kind: 'marketplace_refund', orderId: o.id },
    },
  ].filter(Boolean).sort((a, b) => String(a.userId).localeCompare(String(b.userId), 'en', { numeric: true }));

  for (const move of moves) await wallet.credit({ ...move, currency: o.currency }, transaction);

  const record = (kind, userId, amountMinor, reference) =>
    run('INSERT INTO marketplace_money (order_id, kind, user_id, amount_minor, currency, reference) VALUES (:orderId, :kind, :userId, :amountMinor, :currency, :reference)', {
      orderId: o.id, kind, userId, amountMinor, currency: o.currency, reference,
    }, transaction);
  if (s.releaseMinor > 0) await record('release', o.seller_id, s.sellerMinor, `MKTREL-${o.id}`);
  if (s.feeMinor > 0) await record('fee', null, s.feeMinor, `MKTFEE-${o.id}`);
  if (s.refundMinor > 0) await record('refund', o.buyer_id, s.refundMinor, `MKTREF-${o.id}`);

  await run(
    `UPDATE marketplace_orders SET escrow_state = :state, fee_minor = :fee, released_minor = :released, refunded_minor = :refunded,
            settled_at = NOW(), updated_at = NOW() WHERE id = :id`,
    { id: o.id, state: STATE[outcome], fee: s.feeMinor, released: s.releaseMinor, refunded: s.refundMinor },
    transaction
  );
  return s;
}

/** Puts the bought stock back (cancellations before delivery). */
const restock = (o, transaction) =>
  run('UPDATE marketplace_offers SET stock = CASE WHEN stock IS NULL THEN NULL ELSE stock + :q END, sold = GREATEST(sold - :q, 0), updated_at = NOW() WHERE id = :offerId', {
    q: o.quantity, offerId: o.offer_id,
  }, transaction);

/** The order row again, after changes in this transaction. */
const reload = (id, transaction) => one('SELECT * FROM marketplace_orders WHERE id = :id', { id }, transaction);

module.exports = { settleOrder, restock, reload };
