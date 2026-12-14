const { LiveQuizError } = require('../errors');

/**
 * Repeating shows, as pure rules (step 6).
 *
 * A show holds what every episode shares: title, description, cover, type,
 * currency, sponsor and teams. Each episode has its own date, questions,
 * rewards and price. Once any episode is approved, the shared details are
 * locked: they were reviewed once, and people registered on the strength of them.
 */

/** How far apart episodes are. */
const EVERY = ['day', 'week', 'fortnight', 'month'];
/** Most episodes one show can have. */
const EPISODES_MAX = 12;

/** Statuses where the show's details have been approved and people may have registered. */
const APPROVED_OR_LATER = ['awaiting_funds', 'open', 'live', 'ended'];

/** The fields shared by every episode (the show), in a comparable shape. */
const sharedOf = (d) => ({
  title: d.title,
  description: d.description,
  coverUrl: d.coverUrl,
  kind: d.kind,
  currency: d.currency,
  sponsor: d.sponsor ?? null,
  teams: (d.teams ?? []).map(({ name, badge, colour, cap }) => ({ name, badge, colour, cap: cap ?? null })),
});

/** Whether a save changes anything every episode shares. */
const sharedChanged = (before, after) => JSON.stringify(sharedOf(before)) !== JSON.stringify(sharedOf(after));

/** Cleans { every, count } for adding episodes; `existing` is how many the show has. */
function cleanPattern(body, existing) {
  const every = String(body?.every ?? '');
  if (!EVERY.includes(every)) throw new LiveQuizError(400, 'Choose how often it repeats.', { field: 'every' });
  const room = EPISODES_MAX - existing;
  if (room < 1) throw new LiveQuizError(409, `A show can have at most ${EPISODES_MAX} episodes.`, { field: 'count' });
  const count = Number(body?.count);
  if (!Number.isInteger(count) || count < 1) throw new LiveQuizError(400, 'Add at least 1 episode.', { field: 'count' });
  if (count > room) {
    throw new LiveQuizError(400, `A show can have at most ${EPISODES_MAX} episodes, so you can add ${room} more.`, { field: 'count' });
  }
  return { every, count };
}

/** `from` moved on by `steps` of `every`. Months keep the day, or the month's last day if it's shorter. */
function step(from, every, steps) {
  const d = new Date(from);
  if (every === 'day') d.setUTCDate(d.getUTCDate() + steps);
  else if (every === 'week') d.setUTCDate(d.getUTCDate() + 7 * steps);
  else if (every === 'fortnight') d.setUTCDate(d.getUTCDate() + 14 * steps);
  else {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + steps);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  }
  return d;
}

/** The start times of `count` new episodes after `latest`, one `every` apart. */
function nextStarts(latest, { every, count }) {
  if (!latest) throw new LiveQuizError(400, 'Set when this quiz starts first, so the next episodes can follow it.', { field: 'startsAt' });
  return Array.from({ length: count }, (_, i) => step(latest, every, i + 1));
}

/**
 * The season leaderboard: points added up across a show's ended episodes.
 * Ties: more correct answers, then less total answer time, then whoever played
 * more episodes, then the earliest to register.
 * @param {Array<{ userId, name, avatarUrl, points, correct, answerMs, episodes, firstAt }>} rows
 */
function seasonStandings(rows) {
  const sorted = [...rows].sort(
    (a, b) =>
      b.points - a.points ||
      b.correct - a.correct ||
      a.answerMs - b.answerMs ||
      b.episodes - a.episodes ||
      new Date(a.firstAt).getTime() - new Date(b.firstAt).getTime() ||
      a.userId - b.userId
  );
  let rank = 0;
  let previous = null;
  return sorted.map((r, i) => {
    const same = previous && previous.points === r.points && previous.correct === r.correct && previous.answerMs === r.answerMs;
    if (!same) rank = i + 1;
    previous = r;
    return { rank, userId: r.userId, name: r.name, avatarUrl: r.avatarUrl ?? null, points: r.points, correct: r.correct, episodes: r.episodes };
  });
}

module.exports = { EVERY, EPISODES_MAX, APPROVED_OR_LATER, sharedOf, sharedChanged, cleanPattern, nextStarts, step, seasonStandings };
