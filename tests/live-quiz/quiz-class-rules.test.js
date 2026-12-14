/**
 * The rules a quiz class must pass to be saved and to be sent for review, the
 * reward cost, and when a change to an approved quiz needs another review.
 * Pure functions: no database, no settings.
 */
const {
  cleanDraft, submitProblems, assertSubmittable, rewardPoints, pointsToMinor, needsReview, cleanReason, initials,
} = require('../../modules/liveQuiz/rules/quizClass');

const LIMITS = {
  questionsMin: 3,
  questionsMax: 10,
  secondsDefault: 20,
  secondsMin: 10,
  secondsMax: 120,
  answerSeconds: 10,
  prizePositionsMax: 3,
  teamsMax: 4,
  contestantsMax: 500,
  liveMaxMinutes: 180,
  pointsMax: 100,
  points: { easy: 10, medium: 20, hard: 30 },
  priceMin: 0.1,
  priceMax: 100,
  rewardTotalMax: 1000,
  noticeHours: 24,
};
const NOW = new Date('2026-12-09T12:00:00Z');
const inHours = (h) => new Date(NOW.getTime() + h * 3600_000).toISOString();

const question = (n, extra = {}) => ({
  text: `What is question number ${n}?`,
  options: ['Yes', 'No', 'Maybe'],
  correctIndex: 0,
  difficulty: 'easy',
  ...extra,
});

const complete = (extra = {}) => ({
  title: 'Friday science night',
  description: 'Fun questions.',
  startsAt: inHours(48),
  questions: [question(1), question(2), question(3)],
  rewards: { positions: [50, 30, 10] },
  ...extra,
});

const problemsOf = (input, limits = LIMITS) => submitProblems(cleanDraft(input, limits), limits, NOW);
const fields = (input, limits) => problemsOf(input, limits).map((p) => p.field);

describe('cleanDraft (every save)', () => {
  test('an empty body is a valid, unfinished draft with defaults', () => {
    const draft = cleanDraft({}, LIMITS);
    expect(draft).toMatchObject({
      title: '', kind: 'standard', currency: 'NGN', sponsor: null, startsAt: null,
      durationMinutes: 60, maxContestants: 100, pricePoints: 0,
      points: { easy: 10, medium: 20, hard: 30 }, answerSeconds: 10, turnMode: false,
      teams: [], questions: [], rewards: { positions: [], perCorrect: 0, teamPool: 0 },
    });
  });

  test('tidies text and keeps paragraphs in the description', () => {
    const draft = cleanDraft({ title: '  Big   quiz ', description: 'Line one\r\n\r\n\r\n\r\nLine two  ' }, LIMITS);
    expect(draft.title).toBe('Big quiz');
    expect(draft.description).toBe('Line one\n\nLine two');
  });

  test.each([
    [{ title: 'x'.repeat(121) }, 'title'],
    [{ title: 'bad\u0007title' }, 'title'],
    [{ kind: 'battle' }, 'kind'],
    [{ currency: 'EUR' }, 'currency'],
    [{ coverUrl: 'http://insecure.example/a.png' }, 'coverUrl'],
    [{ coverUrl: 'javascript:alert(1)' }, 'coverUrl'],
    [{ sponsor: { name: 'Acme', url: 'ftp://acme' } }, 'sponsor.url'],
    [{ startsAt: 'next friday' }, 'startsAt'],
    [{ durationMinutes: 5 }, 'durationMinutes'],
    [{ durationMinutes: 181 }, 'durationMinutes'],
    [{ maxContestants: 1 }, 'maxContestants'],
    [{ maxContestants: 501 }, 'maxContestants'],
    [{ pricePoints: -1 }, 'pricePoints'],
    [{ pricePoints: 1.234 }, 'pricePoints'],
    [{ points: { hard: 101 } }, 'points.hard'],
    [{ points: { easy: 2.5 } }, 'points.easy'],
    [{ questions: Array.from({ length: 11 }, (_, i) => question(i)) }, 'questions'],
    [{ questions: [question(1, { options: ['Only one'] })] }, 'questions.0.options'],
    [{ questions: [question(1), question(2, { seconds: 5 })] }, 'questions.1.seconds'],
    [{ rewards: { positions: [3, 2, 1, 1] } }, 'rewards.positions'],
    [{ rewards: { perCorrect: 'lots' } }, 'rewards.perCorrect'],
    [{ kind: 'competition', teams: [{ name: 'A', colour: 'red' }] }, 'teams.0.colour'],
    [{ kind: 'competition', teams: Array.from({ length: 5 }, (_, i) => ({ name: `T${i}`, colour: '#112233' })) }, 'teams'],
  ])('refuses %j (%s)', (input, field) => {
    expect(() => cleanDraft(input, LIMITS)).toThrow(expect.objectContaining({ status: 400, field }));
  });

  test('pictures this server stored are accepted as paths; nothing else is', () => {
    expect(cleanDraft({ coverUrl: '/upload/cover-123.png' }, LIMITS).coverUrl).toBe('/upload/cover-123.png');
    expect(cleanDraft({ sponsor: { name: 'Acme', logoUrl: '/upload/logo.jpg' } }, LIMITS).sponsor.logoUrl).toBe('/upload/logo.jpg');
    for (const bad of ['/upload/../secret', '/uploads/x.png', '/upload/a b.png', '//evil.example/x.png']) {
      expect(() => cleanDraft({ coverUrl: bad }, LIMITS)).toThrow(expect.objectContaining({ field: 'coverUrl' }));
    }
  });

  test('a sponsor without a name is dropped', () => {
    expect(cleanDraft({ sponsor: { logoUrl: 'https://x.example/logo.png' } }, LIMITS).sponsor).toBeNull();
  });

  test('teams are only kept for competitions, with a badge made from the name', () => {
    const teams = [{ name: 'University of Lagos', colour: '#6A57E5' }, { name: 'Covenant', badge: 'CU', colour: '#00aa55', cap: 20 }];
    expect(cleanDraft({ kind: 'standard', teams }, LIMITS).teams).toEqual([]);
    expect(cleanDraft({ kind: 'competition', teams }, LIMITS).teams).toEqual([
      { name: 'University of Lagos', badge: 'UOL', colour: '#6a57e5', cap: null },
      { name: 'Covenant', badge: 'CU', colour: '#00aa55', cap: 20 },
    ]);
  });

  test('questions keep their source and get the default time limit', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const [fromPool, own] = cleanDraft({ questions: [question(1, { source: 'pool', poolQuestionId: id }), question(2, { poolQuestionId: id })] }, LIMITS).questions;
    expect(fromPool).toMatchObject({ source: 'pool', poolQuestionId: id, seconds: 20 });
    expect(own).toMatchObject({ source: 'host', poolQuestionId: null });
  });

  test('prices keep two decimals', () => {
    expect(cleanDraft({ pricePoints: '2.5' }, LIMITS).pricePoints).toBe(2.5);
    expect(cleanDraft({ pricePoints: 0.1 }, LIMITS).pricePoints).toBe(0.1);
  });
});

describe('submitProblems (before review)', () => {
  test('a complete quiz has no problems', () => {
    expect(problemsOf(complete())).toEqual([]);
  });

  test('lists every missing piece of an empty draft', () => {
    expect(fields({})).toEqual(['title', 'startsAt', 'questions']);
  });

  test('needs the notice period before the start', () => {
    expect(fields(complete({ startsAt: inHours(23) }))).toEqual(['startsAt']);
    expect(fields(complete({ startsAt: inHours(24) }))).toEqual([]);
    expect(problemsOf(complete({ startsAt: inHours(-1) }), { ...LIMITS, noticeHours: 0 })[0].message).toMatch(/future/);
  });

  test('a paid quiz must be priced within the limits; free is fine', () => {
    expect(fields(complete({ pricePoints: 0 }))).toEqual([]);
    expect(fields(complete({ pricePoints: 0.05 }))).toEqual(['pricePoints']);
    expect(fields(complete({ pricePoints: 101 }))).toEqual(['pricePoints']);
    expect(fields(complete({ pricePoints: 5 }))).toEqual([]);
  });

  test('prizes can’t grow down the table', () => {
    expect(fields(complete({ rewards: { positions: [10, 20] } }))).toEqual(['rewards.positions.1']);
    expect(fields(complete({ rewards: { positions: [10, 0] } }))).toEqual(['rewards.positions.1']);
    expect(fields(complete({ rewards: { positions: [10, 10, 5] } }))).toEqual([]);
  });

  test('rewards can’t add up to more than the limit', () => {
    const many = Array.from({ length: 10 }, (_, i) => question(i));
    expect(fields(complete({ questions: many, rewards: { positions: [500], perCorrect: 51 } }))).toEqual(['rewards']);
    expect(fields(complete({ questions: many, rewards: { positions: [500], perCorrect: 50 } }))).toEqual([]); // exactly the limit
    expect(fields(complete({ questions: many, rewards: { positions: [500], perCorrect: 50 } }), { ...LIMITS, rewardTotalMax: 999 })).toEqual(['rewards']);
  });

  test('no rewards at all is allowed', () => {
    expect(fields(complete({ rewards: {} }))).toEqual([]);
  });

  test('competitions need two teams with different names', () => {
    const team = (name) => ({ name, colour: '#112233' });
    expect(fields(complete({ kind: 'competition', teams: [team('Lions')] }))).toEqual(['teams']);
    expect(fields(complete({ kind: 'competition', teams: [team('Lions'), team('lions')] }))).toEqual(['teams.1.name']);
    expect(fields(complete({ kind: 'competition', teams: [team('Lions'), team('')] }))).toEqual(['teams.1.name']);
    expect(fields(complete({ kind: 'competition', teams: [team('Lions'), team('Eagles')] }))).toEqual([]);
  });

  test('assertSubmittable throws the first problem and lists them all', () => {
    const draft = cleanDraft({}, LIMITS);
    expect(() => assertSubmittable(draft, LIMITS, NOW)).toThrow(
      expect.objectContaining({ status: 400, field: 'title', details: { problems: expect.any(Array) } })
    );
  });
});

describe('reward cost', () => {
  const rewards = (positions, perCorrect = 0, teamPool = 0) => ({ positions, perCorrect, teamPool });

  test('adds every place, one correct answer per question, and the team pool', () => {
    expect(rewardPoints(rewards([50, 30, 10], 2), 20, 'standard')).toBe(130);
    expect(rewardPoints(rewards([50], 0, 100), 20, 'competition')).toBe(150);
    expect(rewardPoints(rewards([50], 0, 100), 20, 'standard')).toBe(50);
  });

  test('has no floating point drift', () => {
    expect(rewardPoints(rewards([0.1, 0.1, 0.1]), 0, 'standard')).toBe(0.3);
  });

  test('points to kobo or cents, exact for large amounts', () => {
    expect(pointsToMinor(5, 140000)).toBe(700000); // 5 points at ₦1,400
    expect(pointsToMinor(0.5, 100)).toBe(50); // half a point at $1
    expect(pointsToMinor(0.01, 1)).toBe(0); // rounds to the nearest minor unit
    expect(pointsToMinor(1_000_000, 100_000_000)).toBe(100_000_000_000_000);
  });
});

describe('needsReview (changing an approved quiz)', () => {
  const base = cleanDraft(complete(), LIMITS);

  test('moving the time, length or contestant limit does not', () => {
    const after = cleanDraft(complete({ startsAt: inHours(72), durationMinutes: 90, maxContestants: 300 }), LIMITS);
    expect(needsReview(base, after)).toBe(false);
  });

  test.each([
    ['the title', { title: 'Saturday science night' }],
    ['a question', { questions: [question(1), question(2), question(9)] }],
    ['a reward', { rewards: { positions: [60, 30, 10] } }],
    ['the price', { pricePoints: 1 }],
    ['the sponsor', { sponsor: { name: 'Acme' } }],
  ])('changing %s does', (_, change) => {
    expect(needsReview(base, cleanDraft(complete(change), LIMITS))).toBe(true);
  });

  test('renaming a team does', () => {
    const teams = (first) => [{ name: first, colour: '#6a57e5' }, { name: 'Lions', colour: '#e5574f' }];
    const before = cleanDraft(complete({ kind: 'competition', teams: teams('Eagles') }), LIMITS);
    const after = cleanDraft(complete({ kind: 'competition', teams: teams('Hawks') }), LIMITS);
    expect(needsReview(before, after)).toBe(true);
  });
});

describe('reasons and badges', () => {
  test('a reason is required unless said otherwise', () => {
    expect(() => cleanReason('  ')).toThrow(expect.objectContaining({ status: 400, field: 'reason' }));
    expect(cleanReason('  ', { required: false })).toBeNull();
    expect(cleanReason(' Fix question 3 ')).toBe('Fix question 3');
    expect(() => cleanReason('x'.repeat(1001))).toThrow(expect.objectContaining({ status: 400 }));
  });

  test('initials make a short badge', () => {
    expect(initials('University of Lagos')).toBe('UOL');
    expect(initials('  ')).toBe('?');
  });
});

describe('the card style', () => {
  const { cleanPoster, needsReview: changed } = require('../../modules/liveQuiz/rules/quizClass');

  test('left out (an older website) means "keep what is stored"', () => {
    expect(cleanPoster(undefined)).toBeUndefined();
  });

  test('null resets to "Surprise me"; hideTitle is only true when it says so', () => {
    expect(cleanPoster(null)).toEqual({ style: 'auto', hideTitle: false });
    expect(cleanPoster({ style: 'neon' })).toEqual({ style: 'neon', hideTitle: false });
    expect(cleanPoster({ style: 'comic', hideTitle: 'yes' })).toEqual({ style: 'comic', hideTitle: false });
    expect(cleanPoster({ style: 'sports', hideTitle: true })).toEqual({ style: 'sports', hideTitle: true });
  });

  test('unknown styles and odd values are refused', () => {
    expect(() => cleanPoster({ style: 'glitter' })).toThrow(expect.objectContaining({ status: 400, field: 'poster.style' }));
    expect(() => cleanPoster('neon')).toThrow(expect.objectContaining({ status: 400, field: 'poster' }));
  });

  test('changing only the style is not a change that needs review', () => {
    const base = {
      title: 'Quiz', description: '', coverUrl: null, kind: 'standard', currency: 'NGN', sponsor: null, pricePoints: 0,
      points: { easy: 10, medium: 20, hard: 30 }, answerSeconds: 10, turnMode: false, rewards: { positions: [1] }, teams: [], questions: [],
    };
    expect(changed({ ...base, poster: { style: 'auto', hideTitle: false } }, { ...base, poster: { style: 'neon', hideTitle: true } })).toBe(false);
  });
});
