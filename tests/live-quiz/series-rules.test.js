const { cleanPattern, nextStarts, step, sharedChanged, seasonStandings, EPISODES_MAX } = require('../../modules/liveQuiz/rules/series');

const iso = (d) => d.toISOString();

describe('adding episodes', () => {
  test('a pattern needs a known interval and a count that fits', () => {
    expect(cleanPattern({ every: 'week', count: 5 }, 1)).toEqual({ every: 'week', count: 5 });
    expect(() => cleanPattern({ every: 'hourly', count: 2 }, 1)).toThrow(expect.objectContaining({ status: 400, field: 'every' }));
    expect(() => cleanPattern({ every: 'week', count: 0 }, 1)).toThrow(expect.objectContaining({ status: 400, field: 'count' }));
    expect(() => cleanPattern({ every: 'week', count: 1.5 }, 1)).toThrow(expect.objectContaining({ field: 'count' }));
    expect(() => cleanPattern({ every: 'week', count: EPISODES_MAX }, 1)).toThrow(/you can add 11 more/);
    expect(() => cleanPattern({ every: 'week', count: 1 }, EPISODES_MAX)).toThrow(expect.objectContaining({ status: 409 }));
  });

  test('weekly and fortnightly episodes keep the time of day', () => {
    const friday = new Date('2026-12-18T18:00:00.000Z');
    expect(nextStarts(friday, { every: 'week', count: 3 }).map(iso)).toEqual([
      '2026-12-25T18:00:00.000Z',
      '2027-01-01T18:00:00.000Z',
      '2027-01-08T18:00:00.000Z',
    ]);
    expect(iso(step(friday, 'fortnight', 1))).toBe('2027-01-01T18:00:00.000Z');
    expect(iso(step(friday, 'day', 2))).toBe('2026-12-20T18:00:00.000Z');
  });

  test('monthly keeps the day, or the last day of a shorter month', () => {
    const jan31 = new Date('2027-01-31T19:00:00.000Z');
    expect(nextStarts(jan31, { every: 'month', count: 3 }).map(iso)).toEqual([
      '2027-02-28T19:00:00.000Z',
      '2027-03-31T19:00:00.000Z',
      '2027-04-30T19:00:00.000Z',
    ]);
  });

  test('the first episode needs a start time', () => {
    expect(() => nextStarts(null, { every: 'week', count: 1 })).toThrow(expect.objectContaining({ field: 'startsAt' }));
  });
});

describe('shared details', () => {
  const show = { title: 'Friday Night', description: 'Fun', coverUrl: null, kind: 'competition', currency: 'NGN', sponsor: null, teams: [{ name: 'Eagles', badge: 'EA', colour: '#6a57e5', cap: null }] };

  test('an episode’s own fields are not shared', () => {
    expect(sharedChanged(show, { ...show, startsAt: new Date(), pricePoints: 3, questions: [1], rewards: { positions: [5] } })).toBe(false);
  });

  test.each([
    ['the title', { title: 'Saturday Night' }],
    ['the cover', { coverUrl: 'https://x.test/c.png' }],
    ['the currency', { currency: 'USD' }],
    ['the sponsor', { sponsor: { name: 'Acme' } }],
    ['a team', { teams: [{ name: 'Hawks', badge: 'EA', colour: '#6a57e5', cap: null }] }],
  ])('%s is', (_, change) => {
    expect(sharedChanged(show, { ...show, ...change })).toBe(true);
  });
});

describe('the season leaderboard', () => {
  const row = (userId, points, extra = {}) => ({ userId, name: `P${userId}`, points, correct: 0, answerMs: 0, episodes: 1, firstAt: '2026-12-01T00:00:00Z', ...extra });

  test('most points first; ties go to more correct answers, then the faster', () => {
    const out = seasonStandings([row(1, 50, { correct: 4 }), row(2, 80), row(3, 50, { correct: 5 }), row(4, 50, { correct: 5, answerMs: -1 })]);
    expect(out.map((r) => [r.userId, r.rank])).toEqual([
      [2, 1],
      [4, 2],
      [3, 3],
      [1, 4],
    ]);
  });

  test('a true tie shares the rank; more episodes and earlier registration only order the list', () => {
    const out = seasonStandings([row(1, 30, { episodes: 1 }), row(2, 30, { episodes: 2 }), row(3, 10)]);
    expect(out.map((r) => [r.userId, r.rank])).toEqual([
      [2, 1],
      [1, 1],
      [3, 3],
    ]);
  });

  test('an empty season is an empty list', () => {
    expect(seasonStandings([])).toEqual([]);
  });
});
