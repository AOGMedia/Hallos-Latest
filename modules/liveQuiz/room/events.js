const store = require('../services/store');
const video = require('./video');
const trouble = require('./trouble');

/**
 * Sends quiz events into the room's call, as the Hallos system user.
 *
 * Every event carries the episode, its number in sequence and the server time.
 * Events of one quiz go out one at a time, in order. A client that sees a gap
 * (or reconnects) fetches the full state again, so a lost event is never fatal.
 * Sending is best effort: the database is the truth, events only tell the room.
 */
const KIND = 'hallos.quiz';

const tails = new Map(); // episodeId -> promise of the last send
const sent = []; // last few events, for tests and debugging only
const SENT_KEEP = 200;

async function sendNow(episodeId, type, data) {
  const [row] = await store.select(
    'UPDATE live_quiz_episodes SET event_seq = event_seq + 1 WHERE id = :episodeId AND call_id IS NOT NULL RETURNING event_seq, call_id',
    { episodeId }
  );
  if (!row) return null;
  const event = { kind: KIND, type, episodeId, seq: Number(row.event_seq), serverTime: new Date().toISOString(), ...data };
  sent.push(event);
  if (sent.length > SENT_KEEP) sent.shift();
  if (!video.isConfigured()) return event;
  try {
    await video.broadcast(row.call_id, event);
  } catch (error) {
    // Only GetStream failures count towards the staff alert (not database ones).
    trouble.record('event', { episodeId, message: error.message });
    throw error;
  }
  return event;
}

/** Queues one event for the room. Never throws. */
function emit(episodeId, type, data = {}) {
  const previous = tails.get(episodeId) ?? Promise.resolve();
  const next = previous
    .then(() => sendNow(episodeId, type, data))
    .catch((error) => {
      console.error(`[LiveQuiz] Room event ${type} not sent:`, error.message);
      return null;
    });
  tails.set(episodeId, next);
  next.then(() => {
    if (tails.get(episodeId) === next) tails.delete(episodeId);
  });
  return next;
}

/**
 * Coalesces bursts (hundreds of hands going up at once): the first call starts
 * a short timer, later calls in that window are folded into it, and `build()`
 * runs once when it fires to produce the latest data.
 */
const pending = new Map();
function emitSoon(episodeId, type, build, delayMs = 250) {
  const key = `${episodeId}:${type}`;
  if (pending.has(key)) return;
  const timer = setTimeout(async () => {
    pending.delete(key);
    try {
      emit(episodeId, type, await build());
    } catch (error) {
      console.error(`[LiveQuiz] Room event ${type} not built:`, error.message);
    }
  }, delayMs);
  timer.unref?.();
  pending.set(key, timer);
}

module.exports = { KIND, emit, emitSoon, recent: () => [...sent] };
