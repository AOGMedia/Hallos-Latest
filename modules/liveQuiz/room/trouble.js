/**
 * Tells staff when quiz rooms keep failing to reach GetStream (events that
 * didn't get through after their retries, or a room whose video call couldn't
 * open). Quizzes keep running without it (phones fall back to checking the
 * room every few seconds), so this is a heads-up, not an emergency.
 *
 * One failure is noise; THRESHOLD of them within WINDOW_MS is a pattern. Then
 * staff who turned on the "quiz video trouble" alert get an email (the alert
 * service holds repeats to one per person every 15 minutes), and the watch
 * stays quiet for another window before it can raise again.
 *
 * Kept in memory on purpose: it is about this server, right now. Never throws.
 */
const WINDOW_MS = 5 * 60_000;
const THRESHOLD = 5;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function createWatch({ notify, account = () => 'unknown', now = Date.now, threshold = THRESHOLD, windowMs = WINDOW_MS }) {
  let recent = []; // { at, kind, episodeId, message }
  let raisedAt = null;

  function record(kind, { episodeId, message } = {}) {
    try {
      const at = now();
      recent = recent.filter((f) => at - f.at < windowMs);
      recent.push({ at, kind, episodeId, message: String(message || '').slice(0, 200) });
      if (recent.length > 1000) recent = recent.slice(-1000);
      if (recent.length < threshold) return false;
      if (raisedAt !== null && at - raisedAt < windowMs) return false;
      raisedAt = at;
      notify('livequiz.video_trouble', details(recent, account(), windowMs));
      return true;
    } catch (error) {
      console.error('[LiveQuiz] Video trouble watch:', error.message);
      return false;
    }
  }

  return { record, reset: () => ((recent = []), (raisedAt = null)) };
}

function details(failures, account, windowMs) {
  const events = failures.filter((f) => f.kind === 'event').length;
  const calls = failures.filter((f) => f.kind === 'call').length;
  const quizzes = new Set(failures.map((f) => f.episodeId).filter(Boolean)).size;
  const minutes = Math.round(windowMs / 60_000);
  const lines = [];
  if (events) lines.push(`${plural(events, 'quiz update', 'quiz updates')} didn’t reach GetStream in the last ${minutes} minutes, even after retrying.`);
  if (calls) lines.push(calls === 1 ? '1 room couldn’t open its video call.' : `${calls} rooms couldn’t open their video calls.`);
  if (quizzes) lines.push(`Quizzes affected: ${quizzes}.`);
  lines.push(account === 'quiz' ? 'Video account: the quiz classes’ own GetStream account.' : 'Video account: the live classes’ GetStream account (shared).');
  const last = failures[failures.length - 1]?.message;
  if (last) lines.push(`Last error: ${last}`);
  lines.push('Quizzes keep running: phones check the room every few seconds instead. Check the GetStream dashboard for limits or an outage.');
  return { title: 'Quiz rooms are having trouble with live video', lines };
}

// Tests share one server across files whose fake GetStream comes and goes, so
// they can shorten the window (honoured only when NODE_ENV=test).
const testWindowMs = () =>
  process.env.NODE_ENV === 'test' ? Number(process.env.LIVE_QUIZ_TROUBLE_WINDOW_MS_FOR_TESTS) || 0 : 0;

const watch = createWatch({
  notify: (key, d) => require('../../../services/staffAlertService').notify(key, d),
  account: () => require('./video').accountName(),
  windowMs: testWindowMs() || WINDOW_MS,
});

module.exports = { WINDOW_MS, THRESHOLD, createWatch, details, record: watch.record };
