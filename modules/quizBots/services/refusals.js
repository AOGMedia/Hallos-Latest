/**
 * Counts quiz answers the server couldn't save, for the staff health view (the
 * admin's Quiz > AI players tab). A rise here means players are losing answers,
 * like the time answers of "e" were refused and games hung on "Leo is choosing".
 *
 * Kept in memory only: it starts from zero when the server starts, costs
 * nothing per answer that saves, and never touches the database. Capped, so it
 * can't grow without limit.
 */
const MAX_REASONS = 20;
const MAX_LENGTH = 160;

// Not problems: the answer was already in, or the game had already ended.
const HARMLESS = /already answered|not active|not found/i;

let since = new Date();
const reasons = new Map(); // reason -> { count, lastAt }
let aiFailed = 0;

/** A player's answer was refused. Never throws. */
function noteRefused(message) {
  try {
    const reason = String(message || 'Unknown error').replace(/\s+/g, ' ').trim().slice(0, MAX_LENGTH);
    if (HARMLESS.test(reason)) return;
    const known = reasons.get(reason);
    if (known) {
      known.count += 1;
      known.lastAt = new Date();
    } else if (reasons.size < MAX_REASONS) {
      reasons.set(reason, { count: 1, lastAt: new Date() });
    } else {
      const other = reasons.get('Other reasons') || { count: 0, lastAt: null };
      reasons.set('Other reasons', { count: other.count + 1, lastAt: new Date() });
    }
  } catch {
    // counting must never get in the way of answering
  }
}

/** An AI player's answer couldn't be sent (it tries again by itself). */
function noteAiFailed() {
  aiFailed += 1;
}

function view() {
  return {
    since: since.toISOString(),
    refused: [...reasons.entries()]
      .map(([reason, r]) => ({ reason, count: r.count, lastAt: r.lastAt.toISOString() }))
      .sort((a, b) => b.count - a.count),
    aiFailed,
  };
}

/** Tests only. */
function _reset() {
  since = new Date();
  reasons.clear();
  aiFailed = 0;
}

module.exports = { noteRefused, noteAiFailed, view, MAX_REASONS, _reset };
