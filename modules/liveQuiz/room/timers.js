/**
 * In-process timers for round deadlines, so a countdown resolves the moment it
 * runs out. They are only a speed-up: every deadline is stored in the database
 * and the room sweep (every few seconds) resolves any timer that was lost to a
 * restart, or that fired on another server.
 */
const timers = new Map(); // roundId -> timeout

function schedule(roundId, at, fn) {
  cancel(roundId);
  if (!at) return;
  const delay = Math.max(0, new Date(at).getTime() - Date.now()) + 50;
  // setTimeout can't wait more than ~24 days; rounds last seconds.
  const timer = setTimeout(() => {
    timers.delete(roundId);
    fn(roundId);
  }, Math.min(delay, 2 ** 31 - 1));
  timer.unref?.();
  timers.set(roundId, timer);
}

function cancel(roundId) {
  const timer = timers.get(roundId);
  if (timer) clearTimeout(timer);
  timers.delete(roundId);
}

module.exports = { schedule, cancel, size: () => timers.size };
