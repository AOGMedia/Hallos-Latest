const { LiveQuizError } = require('../errors');
const { checkQuestion, tidy } = require('./question');

/**
 * What makes a quiz class valid. Pure functions only (no database, no clock,
 * no settings lookups): callers pass `limits` (from the admin settings) and
 * `now`, so every rule here can be unit-tested on its own.
 *
 * Two levels of checking:
 *   cleanDraft(input, limits)          on every save. Shapes and lengths only, so
 *                                      a host can save a half-built quiz.
 *   submitProblems(draft, limits, now) before review. Everything the quiz needs
 *                                      to run: date, questions, rewards, teams.
 */
const KINDS = ['standard', 'competition'];
const CURRENCIES = ['NGN', 'USD'];
const STATUSES = ['draft', 'in_review', 'changes_requested', 'rejected', 'awaiting_funds', 'open', 'live', 'ended', 'cancelled'];

const TEXT = {
  titleMin: 5,
  titleMax: 120,
  descriptionMax: 2000,
  sponsorNameMax: 80,
  urlMax: 2000,
  teamNameMax: 60,
  badgeMax: 8,
  durationMin: 10,
};
const COLOUR = /^#[0-9a-f]{6}$/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** Statuses where the host can change anything and it stays a draft. */
const FREE_EDIT = ['draft', 'changes_requested'];
/** Approved quizzes: a content change sends them back to review. */
const APPROVED = ['awaiting_funds', 'open'];
/** Statuses that are finished: nothing changes any more. */
const FINAL = ['rejected', 'ended', 'cancelled'];

const bad = (field, message) => new LiveQuizError(400, message, { field });

const isHttpsUrl = (value) => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

/** A picture this server stored itself (local storage, when object storage isn't set up). */
const isOwnUpload = (value) => /^\/upload\/[\w.-]+$/.test(value);

const optionalUrl = (value, field, what, { allowUpload = false } = {}) => {
  if (value == null || value === '') return null;
  if (allowUpload && typeof value === 'string' && isOwnUpload(value)) return value;
  if (typeof value !== 'string' || value.length > TEXT.urlMax || !isHttpsUrl(value)) {
    throw bad(field, `Use a full https:// link for the ${what}.`);
  }
  return value;
};

const plainText = (value, field, max, what, { multiline = false } = {}) => {
  if (value == null) return '';
  if (typeof value !== 'string') throw bad(field, `Use plain text for the ${what}.`);
  const clean = multiline ? value.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() : tidy(value);
  const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : CONTROL_CHARS;
  if (controls.test(value)) throw bad(field, `The ${what} has characters that can’t be shown.`);
  if (clean.length > max) throw bad(field, `Keep the ${what} to ${max} characters.`);
  return clean;
};

/** A whole number in [min, max], or `fallback` when missing. */
const wholeNumber = (value, field, { min, max, fallback, what }) => {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(field, `${what} must be a whole number from ${min} to ${max}.`);
  return n;
};

/** Points with at most 2 decimals, >= 0. Returned as a number (e.g. 2.5). */
const pointsValue = (value, field, what) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || Math.round(n * 100) !== Number((n * 100).toFixed(6)) || n > 10_000_000) {
    throw bad(field, `${what} must be a number of points with at most 2 decimals.`);
  }
  return Math.round(n * 100) / 100;
};

const parseDate = (value, field) => {
  if (value == null || value === '') return null;
  const date = new Date(value);
  if (typeof value !== 'string' || Number.isNaN(date.getTime())) throw bad(field, 'Choose a valid date and time.');
  return date;
};

/**
 * Cleans what the builder sends on save. Throws a 400 LiveQuizError for input
 * that can never be right (wrong type, too long, a broken question); leaves
 * "not finished yet" (no date, too few questions) to submitProblems.
 *
 * `limits` needs: questionsMax, secondsDefault, secondsMin, secondsMax,
 * prizePositionsMax, teamsMax, contestantsMax, liveMaxMinutes, pointsMax,
 * points { easy, medium, hard }, answerSeconds.
 */
/** The card styles a host can pick ("auto": we pick one from the quiz id). */
const POSTER_STYLES = ['auto', 'bubble', 'arcade', 'sports', 'neon', 'comic'];

/**
 * The card's look, or undefined when the save doesn't mention it (older
 * website builds), so the stored choice is kept.
 */
function cleanPoster(value) {
  if (value === undefined) return undefined;
  if (value === null) return { style: 'auto', hideTitle: false };
  if (typeof value !== 'object') throw bad('poster', 'Pick a card style.');
  const style = value.style == null ? 'auto' : value.style;
  if (!POSTER_STYLES.includes(style)) throw bad('poster.style', 'Pick one of the card styles.');
  return { style, hideTitle: value.hideTitle === true };
}

function cleanDraft(input, limits) {
  const body = input && typeof input === 'object' ? input : {};

  const title = plainText(body.title, 'title', TEXT.titleMax, 'title');
  const description = plainText(body.description, 'description', TEXT.descriptionMax, 'description', { multiline: true });
  const coverUrl = optionalUrl(body.coverUrl, 'coverUrl', 'cover picture', { allowUpload: true });
  const poster = cleanPoster(body.poster);

  const kind = body.kind == null ? 'standard' : body.kind;
  if (!KINDS.includes(kind)) throw bad('kind', 'Choose a standard quiz or a competition.');
  const currency = body.currency == null ? 'NGN' : body.currency;
  if (!CURRENCIES.includes(currency)) throw bad('currency', 'Choose naira or dollars.');

  const sponsorIn = body.sponsor && typeof body.sponsor === 'object' ? body.sponsor : {};
  const sponsorName = plainText(sponsorIn.name, 'sponsor.name', TEXT.sponsorNameMax, 'sponsor name');
  const sponsor = sponsorName
    ? {
        name: sponsorName,
        logoUrl: optionalUrl(sponsorIn.logoUrl, 'sponsor.logoUrl', 'sponsor logo', { allowUpload: true }),
        url: optionalUrl(sponsorIn.url, 'sponsor.url', 'sponsor website'),
      }
    : null;

  const startsAt = parseDate(body.startsAt, 'startsAt');
  const durationMinutes = wholeNumber(body.durationMinutes, 'durationMinutes', {
    min: TEXT.durationMin, max: limits.liveMaxMinutes, fallback: Math.min(60, limits.liveMaxMinutes), what: 'The length',
  });
  const maxContestants = wholeNumber(body.maxContestants, 'maxContestants', {
    min: 2, max: limits.contestantsMax, fallback: Math.min(100, limits.contestantsMax), what: 'The number of contestants',
  });
  const pricePoints = body.pricePoints == null || body.pricePoints === '' ? 0 : pointsValue(body.pricePoints, 'pricePoints', 'The entry price');

  const pointsIn = body.points && typeof body.points === 'object' ? body.points : {};
  const points = {};
  for (const level of ['easy', 'medium', 'hard']) {
    points[level] = wholeNumber(pointsIn[level], `points.${level}`, {
      min: 1, max: limits.pointsMax, fallback: Math.min(limits.points[level], limits.pointsMax), what: `Points for ${level} questions`,
    });
  }
  const answerSeconds = wholeNumber(body.answerSeconds, 'answerSeconds', { min: 3, max: 60, fallback: limits.answerSeconds, what: 'The answer timer' });
  const turnMode = body.turnMode === true;

  // Teams: only kept for competitions.
  const teamsIn = Array.isArray(body.teams) ? body.teams : [];
  if (teamsIn.length > limits.teamsMax) throw bad('teams', `A competition can have at most ${limits.teamsMax} teams.`);
  const teams = kind === 'competition'
    ? teamsIn.map((team, i) => {
        const t = team && typeof team === 'object' ? team : {};
        const name = plainText(t.name, `teams.${i}.name`, TEXT.teamNameMax, 'team name');
        const badge = plainText(t.badge, `teams.${i}.badge`, TEXT.badgeMax, 'team badge');
        const colour = typeof t.colour === 'string' && COLOUR.test(t.colour) ? t.colour.toLowerCase() : null;
        if (!colour) throw bad(`teams.${i}.colour`, 'Pick a colour for the team.');
        const cap = wholeNumber(t.cap, `teams.${i}.cap`, { min: 1, max: limits.contestantsMax, fallback: null, what: 'The team size limit' });
        return { name, badge: badge || initials(name), colour, cap };
      })
    : [];

  // Questions: each must be a complete, valid question to be saved.
  const questionsIn = Array.isArray(body.questions) ? body.questions : [];
  if (questionsIn.length > limits.questionsMax) throw bad('questions', `A quiz can have at most ${limits.questionsMax} questions.`);
  const questions = questionsIn.map((q, i) => cleanQuestion(q, i, limits));

  const rewards = cleanRewards(body.rewards, limits);

  return {
    title, description, coverUrl, ...(poster ? { poster } : {}), kind, currency, sponsor,
    startsAt, durationMinutes, maxContestants, pricePoints,
    points, answerSeconds, turnMode, teams, questions, rewards,
  };
}

const initials = (name) =>
  tidy(name)
    .split(' ')
    .filter(Boolean)
    .slice(0, 3)
    .map((word) => word[0].toUpperCase())
    .join('') || '?';

function cleanQuestion(input, i, limits) {
  const q = input && typeof input === 'object' ? input : {};
  const { problems, question } = checkQuestion(q);
  if (problems.length) {
    const field = `questions.${i}.${problems[0].field}`;
    throw new LiveQuizError(400, `Question ${i + 1}: ${problems[0].message}`, { field });
  }
  const source = q.source === 'pool' ? 'pool' : 'host';
  const id = (value) => (typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) ? value : null);
  const seconds = wholeNumber(q.seconds, `questions.${i}.seconds`, {
    min: limits.secondsMin, max: limits.secondsMax, fallback: limits.secondsDefault, what: `Question ${i + 1}’s time limit`,
  });
  return {
    source,
    poolQuestionId: source === 'pool' ? id(q.poolQuestionId) : null,
    text: question.text,
    options: question.options,
    correctIndex: question.correctIndex,
    difficulty: question.difficulty,
    categoryId: id(q.categoryId),
    subjectId: id(q.subjectId),
    topicId: id(q.topicId),
    seconds,
  };
}

/** { positions: [points for 1st, 2nd, ...], perCorrect, teamPool } */
function cleanRewards(input, limits) {
  const r = input && typeof input === 'object' ? input : {};
  const positionsIn = Array.isArray(r.positions) ? r.positions : [];
  if (positionsIn.length > limits.prizePositionsMax) {
    throw bad('rewards.positions', `Reward at most ${limits.prizePositionsMax} places.`);
  }
  const positions = positionsIn.map((p, i) => pointsValue(p, `rewards.positions.${i}`, `The prize for place ${i + 1}`));
  const perCorrect = r.perCorrect == null || r.perCorrect === '' ? 0 : pointsValue(r.perCorrect, 'rewards.perCorrect', 'The reward per correct answer');
  const teamPool = r.teamPool == null || r.teamPool === '' ? 0 : pointsValue(r.teamPool, 'rewards.teamPool', 'The winning team’s reward');
  return { positions, perCorrect, teamPool };
}

/**
 * The most the rewards can cost, in points. Every place is paid, every question
 * can be answered right once (one contestant answers each question), and the
 * team pool is paid once.
 */
function rewardPoints(rewards, questionCount, kind) {
  const cents =
    rewards.positions.reduce((sum, p) => sum + Math.round(p * 100), 0) +
    Math.round(rewards.perCorrect * 100) * questionCount +
    (kind === 'competition' ? Math.round(rewards.teamPool * 100) : 0);
  return cents / 100;
}

/** Points to money in minor units (kobo, cents), rounded half up. Exact for large values. */
function pointsToMinor(points, minorPerPoint) {
  const cents = BigInt(Math.round(points * 100));
  const total = cents * BigInt(minorPerPoint);
  return Number((total + 50n) / 100n);
}

/**
 * Everything that stops a quiz going to review, as [{ field, message }].
 * `limits` adds: questionsMin, priceMin, priceMax, rewardTotalMax, noticeHours.
 */
function submitProblems(draft, limits, now) {
  const problems = [];
  const add = (field, message) => problems.push({ field, message });

  if (draft.title.length < TEXT.titleMin) add('title', `Give the quiz a title of at least ${TEXT.titleMin} characters.`);

  if (!draft.startsAt) add('startsAt', 'Choose when the quiz starts.');
  else {
    const earliest = now.getTime() + limits.noticeHours * 3600_000;
    if (draft.startsAt.getTime() < earliest) {
      add('startsAt', limits.noticeHours > 0
        ? `Start at least ${limits.noticeHours} hour${limits.noticeHours === 1 ? '' : 's'} from now, so there is time to review it.`
        : 'Choose a start time in the future.');
    }
  }

  if (draft.pricePoints > 0 && (draft.pricePoints < limits.priceMin || draft.pricePoints > limits.priceMax)) {
    add('pricePoints', `A paid quiz costs from ${limits.priceMin} to ${limits.priceMax} points. Or make it free.`);
  }

  if (draft.kind === 'competition') {
    if (draft.teams.length < 2) add('teams', 'A competition needs at least 2 teams.');
    const names = new Set();
    draft.teams.forEach((team, i) => {
      if (!team.name) add(`teams.${i}.name`, `Name team ${i + 1}.`);
      else if (names.has(team.name.toLowerCase())) add(`teams.${i}.name`, `Two teams are called ${team.name}.`);
      names.add(team.name.toLowerCase());
    });
  }

  const count = draft.questions.length;
  if (count < limits.questionsMin) add('questions', `Add at least ${limits.questionsMin} questions (you have ${count}).`);

  const { positions, teamPool } = draft.rewards;
  positions.forEach((p, i) => {
    if (p <= 0) add(`rewards.positions.${i}`, `Set a prize for place ${i + 1}, or remove that place.`);
    else if (i > 0 && p > positions[i - 1]) add(`rewards.positions.${i}`, `Place ${i + 1} can’t win more than place ${i}.`);
  });
  if (draft.kind !== 'competition' && teamPool > 0) add('rewards.teamPool', 'Only competitions have a team reward.');
  const total = rewardPoints(draft.rewards, count, draft.kind);
  if (total > limits.rewardTotalMax) add('rewards', `Rewards can add up to at most ${limits.rewardTotalMax} points (these add up to ${total}).`);
  // No rewards at all is allowed: a quiz just for fun or glory.

  return problems;
}

/** submitProblems, as a 400 naming the first problem and listing them all. */
function assertSubmittable(draft, limits, now) {
  const problems = submitProblems(draft, limits, now);
  if (problems.length) {
    throw new LiveQuizError(400, problems[0].message, { field: problems[0].field, details: { problems } });
  }
}

/**
 * Whether a change to an approved quiz needs another review. Only the time,
 * length and contestant limit (and the card style, which only changes how the
 * card looks) can change without one; anything people see or that changes the
 * money (questions, rewards, price, teams, title, cover, sponsor) is reviewed
 * again.
 */
function needsReview(before, after) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const content = (d) => ({
    title: d.title, description: d.description, coverUrl: d.coverUrl, kind: d.kind, currency: d.currency,
    sponsor: d.sponsor, pricePoints: d.pricePoints, points: d.points, answerSeconds: d.answerSeconds,
    turnMode: d.turnMode, rewards: d.rewards,
    teams: d.teams.map(({ name, badge, colour, cap }) => ({ name, badge, colour, cap })),
    questions: d.questions.map(({ text, options, correctIndex, difficulty, seconds }) => ({ text, options, correctIndex, difficulty, seconds })),
  });
  return !same(content(before), content(after));
}

/** A reason staff (or the host) give for a decision: plain text, up to 1000 characters. */
function cleanReason(value, { required = true, field = 'reason' } = {}) {
  const reason = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (!reason) {
    if (required) throw bad(field, 'Say why, so the host knows what to do.');
    return null;
  }
  if (reason.length > 1000) throw bad(field, 'Keep the reason to 1000 characters.');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason)) throw bad(field, 'Use plain text for the reason.');
  return reason;
}

module.exports = {
  KINDS, CURRENCIES, STATUSES, FREE_EDIT, APPROVED, FINAL, TEXT,
  POSTER_STYLES, cleanPoster, cleanDraft, cleanReason, cleanRewards, submitProblems, assertSubmittable, rewardPoints, pointsToMinor, needsReview, initials, isHttpsUrl,
};
