/**
 * The AI player runtime against an in-memory game: no database, no network.
 * Every module that would touch the database is replaced by a fake that keeps
 * the same promises as the real one (submitAnswer records an answer and ends
 * the game when both sides are done; forfeitMatch ends it at once).
 */

const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);
const MATCH = '11111111-1111-4111-8111-111111111111';
const BOT = 900;
const HUMAN = 7;
const DIFFS = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard'];

const world = {};
function resetWorld() {
  world.questions = DIFFS.map((d, i) => ({ id: `q${i}`, questionText: `Q${i}?`, options: { a: '1', b: '2', c: '3', d: '4' }, difficulty: d, correctAnswer: 'abcd'[i % 4] }));
  world.match = { id: MATCH, status: 'active', startedAt: new Date(T0), questions: world.questions.map((q) => q.id), categoryId: 'cat-1', winnerId: null };
  world.botRow = { match_id: MATCH, persona_key: 'leo', bot_user_id: BOT, human_user_id: HUMAN, category_id: 'cat-1', plan: null, status: 'active', end_reason: null, runner_id: null, lease_until: null };
  world.answers = [];
  world.forfeits = [];
  world.submitCalls = 0;
  world.hangBot = false;
  world.settled = false;
}

jest.mock('../../config/db', () => ({
  query: jest.fn(async (sql, { replacements = {} } = {}) => {
    const row = world.botRow;
    if (/SELECT persona_key, bot_user_id/.test(sql)) return [row.match_id === replacements.id ? [{ ...row }] : []];
    if (/SET plan = COALESCE/.test(sql)) {
      if (!row.plan) row.plan = JSON.parse(replacements.plan);
      return [[{ plan: row.plan }]];
    }
    if (/SET runner_id = :me, lease_until/.test(sql)) {
      const free = row.status === 'active' && (!row.runner_id || row.runner_id === replacements.me || row.lease_until < Date.now());
      if (!free || (replacements.id && replacements.id !== row.match_id)) return [[]];
      row.runner_id = replacements.me;
      row.lease_until = Date.now() + 20000;
      return [[{ match_id: row.match_id }]];
    }
    if (/SELECT id, status FROM quiz_matches/.test(sql)) return [[{ id: world.match.id, status: world.match.status }]];
    if (/SET status = 'ended'/.test(sql)) {
      if (row.status === 'active') Object.assign(row, { status: 'ended', end_reason: replacements.reason, runner_id: null, lease_until: null });
      return [[]];
    }
    throw new Error(`Unexpected SQL in test: ${sql}`);
  }),
}));

jest.mock('../../models/QuizMatch', () => ({
  findByPk: jest.fn(async (id) => (id === world.match.id ? { ...world.match } : null)),
}));
jest.mock('../../models/QuizQuestion', () => ({ findAll: jest.fn(async () => world.questions) }));
jest.mock('../../models/QuizCategory', () => ({ findByPk: jest.fn(async () => ({ name: 'Science' })) }));
jest.mock('../../models/QuizMatchAnswer', () => ({
  findAll: jest.fn(async () => [...world.answers].sort((a, b) => a.serverTimestamp - b.serverTimestamp)),
}));
jest.mock('../../modules/quizBots/knowledge', () => ({ getKnowledge: jest.fn(async () => new Map()) }));
jest.mock('../../modules/quizBots/services/accounts', () => ({ botUserIds: () => [900] }));
jest.mock('../../services/websocketManager', () => ({ registerServerPlayer: jest.fn() }));

// The real lobbyService rules that matter here: one answer per question, the
// game ends when both sides have answered everything, forfeits end it at once.
jest.mock('../../services/lobbyService', () => ({
  isAiTurnMatch: (match) => (match.participants || []).some((p) => p.isBot && p.turns),
  submitAnswer: jest.fn(async (matchId, userId, questionId, option, clientTimestamp, { answerSeconds } = {}) => {
    world.submitCalls++;
    if (world.hangBot && userId === BOT) return new Promise(() => {}); // an answer that never comes back
    if (world.match.status !== 'active') throw new Error('Match is not active');
    if (world.answers.some((a) => a.userId === userId && a.questionId === questionId)) throw new Error('Question already answered');
    world.answers.push({ userId, questionId, option, serverTimestamp: Date.now(), answerSeconds });
    const done = (id) => world.answers.filter((a) => a.userId === id).length === world.questions.length;
    if (done(BOT) && done(HUMAN)) {
      world.match.status = 'completed';
      // What lobbyService.endMatch sends each player (the AI gets it as a server-side player).
      setTimeout(() => world.sendToBot?.('match_ended', { player1UserId: HUMAN, player2UserId: BOT }), 0);
    }
    return { success: true };
  }),
  endMatch: jest.fn(async () => {
    if (world.match.status !== 'active') throw new Error('Match is not active');
    world.match.status = 'completed';
    world.settled = true;
    return { success: true };
  }),
  forfeitMatch: jest.fn(async (matchId, loserId) => {
    if (world.match.status !== 'active') throw new Error('Match is not active');
    world.forfeits.push(loserId);
    world.match.status = 'completed';
    return { success: true };
  }),
}));

const { INTRO_MS, REVEAL_MS, CLOCK_CAP_MS } = require('../../modules/quizBots/brain/pacing');

let runner;
beforeEach(() => {
  jest.useFakeTimers({ now: T0 });
  resetWorld();
  jest.isolateModules(() => {
    runner = require('../../modules/quizBots/runtime/runner');
  });
  // websocketManager.sendOrQueue → the AI player's handler, as registerServerPlayer wires it.
  world.sendToBot = (event, payload) => runner.onServerPlayerEvent(BOT, event, payload);
});
afterEach(() => {
  runner.stopAll();
  jest.useRealTimers();
});

const botAnswers = () => world.answers.filter((a) => a.userId === BOT);
const humanAnswers = () => world.answers.filter((a) => a.userId === HUMAN);

/** The player answers the next question now, and the AI hears about it like a person's app would. */
async function playerAnswers() {
  const q = world.questions[humanAnswers().length];
  await require('../../services/lobbyService').submitAnswer(MATCH, HUMAN, q.id, 'a');
  runner.onServerPlayerEvent(BOT, 'opponent_progress', { userId: HUMAN, answersCount: humanAnswers().length });
}

describe('a game played in turns', () => {
  const { TURN_INTRO_MS, TURN_REVEAL_MS, TURN_THINK_MIN_MS, QUESTION_MS } = require('../../modules/quizBots/brain/pacing');
  beforeEach(() => {
    world.match.participants = [{ userId: HUMAN }, { userId: BOT, isBot: true, turns: true }];
  });

  test('the player goes first every time, however long they take, and the last answer is paced like the rest', async () => {
    await runner.adopt(MATCH);
    await jest.advanceTimersByTimeAsync(TURN_INTRO_MS);
    for (let i = 0; i < 10; i++) {
      await jest.advanceTimersByTimeAsync(i % 2 ? 2000 : 14000);
      expect(botAnswers()).toHaveLength(i); // never ahead of the player
      await playerAnswers();
      await jest.advanceTimersByTimeAsync(TURN_THINK_MIN_MS - 100);
      expect(botAnswers()).toHaveLength(i); // seen choosing, the last question too
      await jest.advanceTimersByTimeAsync(QUESTION_MS);
      expect(botAnswers()).toHaveLength(i + 1);
      await jest.advanceTimersByTimeAsync(TURN_REVEAL_MS);
    }
    expect(world.match.status).toBe('completed');
    expect(world.botRow).toMatchObject({ status: 'ended', end_reason: 'completed' });
    // The time it reports is the time it took.
    botAnswers().forEach((answer, i) => {
      expect(answer.answerSeconds).toBeCloseTo((answer.serverTimestamp - humanAnswers()[i].serverTimestamp) / 1000, 1);
    });
  });

  test('a restart in the middle of the AI\'s turn carries on', async () => {
    await runner.adopt(MATCH);
    await jest.advanceTimersByTimeAsync(TURN_INTRO_MS + 3000);
    await playerAnswers();
    runner.stopAll();
    jest.isolateModules(() => {
      runner = require('../../modules/quizBots/runtime/runner');
    });
    await jest.advanceTimersByTimeAsync(21000);
    expect(botAnswers()).toHaveLength(0);
    await runner.sweep();
    await jest.advanceTimersByTimeAsync(100);
    expect(botAnswers()).toHaveLength(1);
  });

  test('an AI that fell behind plays the missed questions at once, then takes the current turn', async () => {
    await runner.adopt(MATCH);
    await jest.advanceTimersByTimeAsync(TURN_INTRO_MS);
    world.hangBot = true; // a slow moment: the AI's answers don't go through
    await playerAnswers();
    await playerAnswers();
    await playerAnswers();
    world.hangBot = false;
    // The stuck answer is dropped by a restart; the new server picks the game up.
    runner.stopAll();
    jest.isolateModules(() => {
      runner = require('../../modules/quizBots/runtime/runner');
    });
    await jest.advanceTimersByTimeAsync(21000);
    await runner.sweep();
    await jest.advanceTimersByTimeAsync(1000);
    expect(botAnswers()).toHaveLength(2); // the two missed ones, straight away
    const { TURN_CLOCK_MS } = require('../../modules/quizBots/brain/pacing');
    await jest.advanceTimersByTimeAsync(TURN_CLOCK_MS);
    expect(botAnswers()).toHaveLength(3); // the current one, inside its clock
  });

  test('a player left waiting on the results is never stuck: the game is settled as it stands', async () => {
    await runner.adopt(MATCH);
    await jest.advanceTimersByTimeAsync(TURN_INTRO_MS);
    world.hangBot = true;
    for (let i = 0; i < 10; i++) await playerAnswers();
    for (let t = 0; t < 60000; t += 3000) {
      await jest.advanceTimersByTimeAsync(3000);
      await runner.sweep();
    }
    expect(world.settled).toBe(true);
    expect(world.match.status).toBe('completed');
    expect(world.forfeits).toEqual([]); // the player didn't leave: nobody forfeits
    expect(world.botRow).toMatchObject({ status: 'ended', end_reason: 'ai_stalled' });
  });

  test('a player who leaves on their turn still ends the game', async () => {
    await runner.adopt(MATCH);
    for (let t = 0; t < 110000; t += 3000) {
      await jest.advanceTimersByTimeAsync(3000);
      await runner.sweep();
    }
    expect(world.forfeits).toEqual([HUMAN]);
    expect(botAnswers()).toHaveLength(0);
  });
});

describe('the AI side of a game', () => {
  test('plays all ten questions in step with the player, then the game ends', async () => {
    await runner.adopt(MATCH);
    const playerPace = [6000, 4000, 9000, 3000, 7000, 5000, 8000, 4000, 6000, 5000];

    await jest.advanceTimersByTimeAsync(INTRO_MS);
    for (const thinking of playerPace) {
      await jest.advanceTimersByTimeAsync(thinking);
      await playerAnswers();
      await jest.advanceTimersByTimeAsync(REVEAL_MS);
    }
    await jest.advanceTimersByTimeAsync(15000);

    const mine = botAnswers();
    const theirs = humanAnswers();
    expect(mine).toHaveLength(10);
    expect(world.match.status).toBe('completed');
    expect(world.botRow).toMatchObject({ status: 'ended', end_reason: 'completed' });

    // Never looked at a question before the player could: each answer comes after the player reached it.
    mine.forEach((answer, i) => {
      const playerSawItAt = i === 0 ? T0 + INTRO_MS : theirs[i - 1].serverTimestamp + REVEAL_MS;
      expect(answer.serverTimestamp).toBeGreaterThanOrEqual(Math.min(playerSawItAt, (i === 0 ? T0 : mine[i - 1].serverTimestamp) + CLOCK_CAP_MS));
      // And always inside the server's window, so no answer is turned into a timeout.
      const clockStart = i === 0 ? T0 : mine[i - 1].serverTimestamp;
      expect(answer.serverTimestamp - clockStart).toBeLessThanOrEqual(CLOCK_CAP_MS);
    });
  });

  test('the plan is saved once and is the same game after a restart', async () => {
    await runner.adopt(MATCH);
    const planBefore = world.botRow.plan;
    expect(planBefore.steps).toHaveLength(10);

    await jest.advanceTimersByTimeAsync(INTRO_MS);
    for (let i = 0; i < 3; i++) {
      await jest.advanceTimersByTimeAsync(4000);
      await playerAnswers();
      await jest.advanceTimersByTimeAsync(REVEAL_MS + 6000);
    }
    const answeredBefore = botAnswers().length;
    expect(answeredBefore).toBeGreaterThanOrEqual(2);

    // The server restarts: everything in memory is gone, the lease runs out, a sweep picks the game up.
    runner.stopAll();
    jest.isolateModules(() => {
      runner = require('../../modules/quizBots/runtime/runner');
    });
    await jest.advanceTimersByTimeAsync(21000);
    await runner.sweep();

    expect(world.botRow.plan).toEqual(planBefore);
    for (let i = 3; i < 10; i++) {
      await playerAnswers();
      await jest.advanceTimersByTimeAsync(REVEAL_MS + 5000);
      await runner.sweep();
    }
    await jest.advanceTimersByTimeAsync(15000);

    const mine = botAnswers();
    expect(mine).toHaveLength(10);
    expect(new Set(mine.map((a) => a.questionId)).size).toBe(10); // nothing answered twice
    mine.forEach((a, i) => expect(a.option).toBe(planBefore.steps[i].option)); // the same game
    expect(world.match.status).toBe('completed');
  });

  test('a player who leaves loses by forfeit after a while, like a dropped connection', async () => {
    await runner.adopt(MATCH);
    await jest.advanceTimersByTimeAsync(INTRO_MS + 4000);
    await playerAnswers();

    // Nothing more from the player. The sweep runs every few seconds.
    for (let t = 0; t < 100000; t += 3000) {
      await jest.advanceTimersByTimeAsync(3000);
      await runner.sweep();
    }

    expect(world.forfeits).toEqual([HUMAN]);
    expect(world.botRow).toMatchObject({ status: 'ended', end_reason: 'player_left' });
    const answeredAtForfeit = botAnswers().length;
    await jest.advanceTimersByTimeAsync(30000);
    expect(botAnswers()).toHaveLength(answeredAtForfeit); // stops playing once it's over
  });

  test('a game ended elsewhere (the player forfeited) stops the AI on the next sweep', async () => {
    await runner.adopt(MATCH);
    await jest.advanceTimersByTimeAsync(INTRO_MS + 3000);
    world.match.status = 'completed';
    await runner.sweep();
    expect(world.botRow).toMatchObject({ status: 'ended', end_reason: 'completed' });
    const calls = world.submitCalls;
    await jest.advanceTimersByTimeAsync(60000);
    expect(world.submitCalls).toBe(calls);
  });

  test('only one server plays a game: a live lease held elsewhere is left alone', async () => {
    world.botRow.runner_id = 'another-server';
    world.botRow.lease_until = Date.now() + 20000;
    await runner.adopt(MATCH);
    await jest.advanceTimersByTimeAsync(INTRO_MS + 12000);
    expect(botAnswers()).toHaveLength(0);
  });
});
