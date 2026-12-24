/**
 * The staff health view's newer parts (admin: Quiz > AI players): refused
 * answers counted in memory, and how each day's AI games ended.
 */
const mockQuery = jest.fn();
jest.mock('../config/db', () => ({ query: (...args) => mockQuery(...args) }));
jest.mock('../modules/quizBots/knowledge/chain', () => ({ lanesHealth: () => [] }));
jest.mock('../modules/quizBots/knowledge/usage', () => ({ refresh: async () => {}, today: async () => new Map() }));
jest.mock('../modules/quizBots/knowledge/store', () => ({ bankStats: async () => null, toCheck: async () => [] }));
jest.mock('../modules/quizBots/knowledge/warmer', () => ({ status: () => ({}) }));
jest.mock('../modules/quizBots/runtime/runner', () => ({ stats: () => ({ playing: 2 }) }));
jest.mock('../modules/quizBots/knowledge', () => ({ llmEnabled: () => false }));
jest.mock('../modules/quizBots/settings', () => ({ isEnabled: () => true }));

const refusals = require('../modules/quizBots/services/refusals');
const { health, outcomesByDay } = require('../modules/quizBots/services/health');

beforeEach(() => {
  refusals._reset();
  mockQuery.mockReset();
});

describe('refused answers', () => {
  test('are counted by reason, most first', () => {
    refusals.noteRefused('Validation error: Validation isIn on selectedAnswer failed');
    refusals.noteRefused('Validation error: Validation isIn on selectedAnswer failed');
    refusals.noteRefused('Too many answer submissions. Please slow down.');
    const { refused, since } = refusals.view();
    expect(refused).toEqual([
      expect.objectContaining({ reason: 'Validation error: Validation isIn on selectedAnswer failed', count: 2 }),
      expect.objectContaining({ reason: 'Too many answer submissions. Please slow down.', count: 1 }),
    ]);
    expect(Number.isNaN(Date.parse(since))).toBe(false);
  });

  test('leave out what is not a problem', () => {
    refusals.noteRefused('Question already answered');
    refusals.noteRefused('Match is not active');
    refusals.noteRefused('Match not found');
    expect(refusals.view().refused).toEqual([]);
  });

  test('never grow past a limit, and never throw', () => {
    for (let i = 0; i < 50; i++) refusals.noteRefused(`reason ${i}`);
    refusals.noteRefused(undefined);
    const { refused } = refusals.view();
    expect(refused.length).toBeLessThanOrEqual(refusals.MAX_REASONS + 1);
    expect(refused.find((r) => r.reason === 'Other reasons').count).toBe(31);
  });

  test('AI answers that could not be sent are counted too', () => {
    refusals.noteAiFailed();
    refusals.noteAiFailed();
    expect(refusals.view().aiFailed).toBe(2);
  });
});

describe('how games ended, by day', () => {
  const now = new Date('2026-12-24T15:00:00Z');

  test('lists all 7 days, oldest first, with no gaps', async () => {
    mockQuery.mockResolvedValue([[
      { day: '2026-12-24', total: 10, playerLeft: 2, aiStalled: 1, tooLong: 0, forfeited: 3 },
      { day: '2026-12-20', total: 5, playerLeft: 0, aiStalled: 0, tooLong: 0, forfeited: 0 },
    ]]);
    const days = await outcomesByDay(now);
    expect(days.map((d) => d.date)).toEqual(['2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']);
    expect(days[6]).toEqual({ date: '2026-12-24', finished: 4, playerLeft: 2, aiStalled: 1, tooLong: 0, forfeited: 3 });
    expect(days[2].finished).toBe(5);
    expect(days[0]).toEqual({ date: '2026-12-18', finished: 0, playerLeft: 0, aiStalled: 0, tooLong: 0, forfeited: 0 });
    // From the start of the oldest day.
    expect(mockQuery.mock.calls[0][1].replacements.from.toISOString()).toBe('2026-12-18T00:00:00.000Z');
  });

  test('the health view carries them, and the refused answers', async () => {
    mockQuery.mockResolvedValue([[]]);
    refusals.noteRefused('boom');
    const view = await health();
    expect(view.outcomes).toHaveLength(7);
    expect(view.answers.refused).toEqual([expect.objectContaining({ reason: 'boom', count: 1 })]);
    expect(view.games.last7Days[0]).toEqual(expect.objectContaining({ avatarUrl: expect.stringContaining('http') }));
  });

  test('a failed read leaves the rest of the view working', async () => {
    mockQuery.mockRejectedValue(new Error('db down'));
    const view = await health();
    expect(view.outcomes).toEqual([]);
    expect(view.games.last7Days).toEqual([]);
    expect(view.games.playingNow).toBe(2);
    expect(view.enabled).toBe(true);
    expect(view.answers).toEqual(expect.objectContaining({ refused: [], aiFailed: 0 }));
  });
});
