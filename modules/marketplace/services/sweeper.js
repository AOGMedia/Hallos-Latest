const notify = require('../notify');
const { setting } = require('../settings');
const { isReady } = require('../storage/ensureTables');
const { select, addEvent } = require('./store');

/**
 * The minute timer for order deadlines. Money never moves here: a missed
 * deadline only sends the order to staff (who decide) or tells someone.
 *
 * Each step claims its orders in one UPDATE ... RETURNING (rows locked with
 * SKIP LOCKED, at most BATCH a minute), so a second server running the same
 * timer never handles an order twice, and a buyer or seller acting at the
 * same moment simply wins or waits for the row lock.
 */
const BATCH = 100;

const claim = (setSql, whereSql, replacements = {}) =>
  select(
    `UPDATE marketplace_orders SET ${setSql}, updated_at = NOW()
      WHERE id IN (SELECT id FROM marketplace_orders WHERE escrow_state = 'held' AND decision_outcome IS NULL AND ${whereSql}
                    ORDER BY created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    replacements
  );

const toHallos = (reason) => `stage = 'with_hallos', hallos_reason = '${reason}', sent_to_hallos_at = NOW()`;

/** Tells both sides and staff that an order is waiting on a decision, and records why. */
async function sentToHallos(rows, why) {
  for (const o of rows) {
    await addEvent(o.id, 'window_ended', why(o));
    notify.order('with_hallos_buyer', o);
    notify.order('with_hallos_seller', o);
  }
  if (rows.length) {
    notify.staff('marketplace.case_opened', {
      title: rows.length === 1 ? `A held payment needs a decision: ${rows[0].offer_title}` : `${rows.length} held payments need a decision`,
      lines: rows.slice(0, 5).map((o) => `${o.reference}: ${o.offer_title} (${notify.money(o.gross_minor, o.currency)})`),
      path: rows.length === 1 ? `/marketplace/decisions/${rows[0].id}` : '/marketplace/decisions',
    });
  }
}

async function sweepOnce() {
  // 1. Delivered, and the buyer neither confirmed nor reported a problem in time.
  const silent = await claim(toHallos('no_answer'), "stage = 'delivered' AND confirm_by < NOW()");
  await sentToHallos(silent, () => 'The buyer didn’t confirm or report a problem in time');

  // 2. A problem the seller and buyer didn't settle in time.
  const unsettled = await claim(toHallos('problem'), "stage = 'problem' AND reply_by < NOW()");
  await sentToHallos(unsettled, () => 'The problem wasn’t settled in time');

  // 3. Shipped but never marked delivered: after the time to ship plus the time to confirm, staff check it.
  const days = Number(setting('deliver_days_physical')) + Number(setting('confirm_days_physical'));
  const stale = await claim(toHallos('no_answer'), "stage = 'shipped' AND shipped_at < NOW() - make_interval(days => :days)", { days });
  await sentToHallos(stale, () => 'Shipped, but never marked delivered or confirmed');

  // 4. The seller missed the delivery date: tell the buyer once that they can cancel for a full refund.
  const late = await claim('late_notified_at = NOW()', "stage = 'to_deliver' AND deliver_by < NOW() AND late_notified_at IS NULL");
  for (const o of late) notify.order('late', o);

  // 5. Reminders to confirm: once halfway through the window, once on the last day.
  const reminded = await claim(
    'reminders_sent = reminders_sent + 1, last_reminded_at = NOW()',
    `stage = 'delivered' AND confirm_by > NOW() AND (
       (reminders_sent = 0 AND NOW() >= delivered_at + (confirm_by - delivered_at) / 2)
    OR (reminders_sent = 1 AND confirm_by - NOW() <= INTERVAL '1 day' AND last_reminded_at < NOW() - INTERVAL '6 hours'))`
  );
  for (const o of reminded) {
    await addEvent(o.id, 'reminder', 'Reminded the buyer to confirm or report a problem');
    notify.order('reminder', o);
  }
}

let running = false;
/** Safe to call from a timer: never overlaps itself and never throws. */
async function sweep() {
  if (running || !isReady()) return;
  running = true;
  try {
    await sweepOnce();
  } catch (error) {
    console.error('[Marketplace] Sweeper failed:', error.message);
  } finally {
    running = false;
  }
}

/** Starts the minute timer (call once, after the server is listening). */
function startSweeper() {
  require('node-cron').schedule('* * * * *', sweep);
  console.log('✅ Marketplace sweeper scheduled');
}

module.exports = { sweep, sweepOnce, startSweeper };
