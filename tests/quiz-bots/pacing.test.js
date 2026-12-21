const {
  answerDueAt, reportedSeconds, INTRO_MS, REVEAL_MS, QUESTION_MS, CLOCK_CAP_MS, MIN_REACTION_MS,
} = require('../../modules/quizBots/brain/pacing');

const T0 = 1_000_000;
const step = (thinkMs, option = 'a') => ({ option, thinkMs });

describe('when the AI answers', () => {
  test('question 1: after the intro plus its thinking time', () => {
    const due = answerDueAt({ index: 0, startedAt: T0, humanAnsweredAt: [], step: step(3000) });
    expect(due.waitingForPlayer).toBe(false);
    expect(due.viewAt).toBe(T0 + INTRO_MS);
    expect(due.dueAt).toBe(T0 + INTRO_MS + 3000);
  });

  test('never later than the server allows after its own clock starts', () => {
    const due = answerDueAt({ index: 0, startedAt: T0, humanAnsweredAt: [], step: step(9000) });
    expect(due.dueAt).toBe(T0 + CLOCK_CAP_MS);
    const later = answerDueAt({ index: 3, startedAt: T0, lastBotAnswerAt: T0 + 30000, humanAnsweredAt: [1, 2, T0 + 40000], step: step(9000) });
    expect(later.dueAt).toBe(T0 + 30000 + CLOCK_CAP_MS);
  });

  test('answers the question the player is on: waits for the player to get there', () => {
    // The AI answered question 2 at +20 s; the player answered question 2 at +24 s.
    const due = answerDueAt({ index: 2, startedAt: T0, lastBotAnswerAt: T0 + 20000, humanAnsweredAt: [T0 + 8000, T0 + 24000], step: step(2500) });
    expect(due.viewAt).toBe(T0 + 24000 + REVEAL_MS);
    expect(due.dueAt).toBe(T0 + 24000 + REVEAL_MS + 2500);
  });

  test('the player is still on an earlier question: wait as long as a person could, then move on', () => {
    const due = answerDueAt({ index: 2, startedAt: T0, lastBotAnswerAt: T0 + 20000, humanAnsweredAt: [T0 + 8000], step: step(2500) });
    expect(due.waitingForPlayer).toBe(true);
    expect(due.dueAt).toBe(T0 + 20000 + CLOCK_CAP_MS);
    expect(due.viewAt).toBe(T0 + 20000 + REVEAL_MS); // for the reported time
  });

  test('the player is ahead: the AI plays at its own pace, never faster than a person can read', () => {
    const due = answerDueAt({ index: 2, startedAt: T0, lastBotAnswerAt: T0 + 20000, humanAnsweredAt: [T0 + 5000, T0 + 9000], step: step(100) });
    expect(due.viewAt).toBe(T0 + 20000 + REVEAL_MS);
    expect(due.dueAt).toBe(T0 + 20000 + REVEAL_MS + MIN_REACTION_MS);
  });

  test('a timeout comes when the question runs out, still within the server limit', () => {
    const due = answerDueAt({ index: 0, startedAt: T0, humanAnsweredAt: [], step: step(null, 'timeout') });
    expect(due.dueAt).toBe(Math.min(T0 + INTRO_MS + QUESTION_MS, T0 + CLOCK_CAP_MS));
  });

  test('stays inside the 12-second window the server enforces, whatever the inputs', () => {
    // Timestamps are whole milliseconds (Date.now(), quiz_match_answers.server_timestamp).
    const ms = (max) => Math.floor(Math.random() * max);
    for (let i = 0; i < 2000; i++) {
      const last = T0 + ms(60000);
      const human = [T0 + ms(90000)];
      const due = answerDueAt({ index: 1, startedAt: T0, lastBotAnswerAt: last, humanAnsweredAt: human, step: step(ms(12000)) });
      expect(due.dueAt - last).toBeLessThanOrEqual(CLOCK_CAP_MS);
      expect(due.dueAt - last).toBeLessThan(12000);
    }
  });
});

describe('the time the AI reports', () => {
  test('whole seconds since it saw the question, 0 to 10, like the quiz app', () => {
    expect(reportedSeconds(T0 + 3999, T0)).toBe(3);
    expect(reportedSeconds(T0 + 25000, T0)).toBe(10);
    expect(reportedSeconds(T0 - 500, T0)).toBe(0);
    expect(reportedSeconds(T0, null)).toBe(0);
  });
});

describe('when the player has finished first', () => {
  const { catchUpAnswer, CATCH_UP_GAP_MS } = require('../../modules/quizBots/brain/pacing');
  // The server scores (clientTimestamp - the AI's previous answer); this is what the AI would send at its own pace.
  const naturalScoreGap = (last, thinkMs) => {
    const view = last + REVEAL_MS;
    const at = Math.min(view + Math.max(thinkMs, MIN_REACTION_MS), last + CLOCK_CAP_MS);
    return at - reportedSeconds(at, view) * 1000 - last;
  };

  test('the AI answers quickly instead of making the player wait', () => {
    const due = catchUpAnswer({ index: 4, startedAt: T0, lastBotAnswerAt: T0 + 40000, step: step(7300) });
    expect(due.dueAt).toBe(T0 + 40000 + CATCH_UP_GAP_MS);
    expect(due.catchingUp).toBe(true);
  });

  test.each([900, 2500, 7300, 9999, 15000])('the score is the same as at its own pace (thinks %i ms)', (thinkMs) => {
    const last = T0 + 40000;
    const due = catchUpAnswer({ index: 4, startedAt: T0, lastBotAnswerAt: last, step: step(thinkMs) });
    expect(due.clientTimestamp - last).toBe(naturalScoreGap(last, thinkMs));
    // Same rule as the natural path: the scored gap stays inside the question window.
    expect(due.clientTimestamp - last).toBeGreaterThanOrEqual(0);
    expect(due.clientTimestamp - last).toBeLessThanOrEqual(CLOCK_CAP_MS);
  });

  test('question 1 counts from the match start, after the intro', () => {
    const due = catchUpAnswer({ index: 0, startedAt: T0, lastBotAnswerAt: null, step: step(3400) });
    expect(due.dueAt).toBe(T0 + CATCH_UP_GAP_MS);
    expect(due.clientTimestamp).toBe(T0 + INTRO_MS + 3400 - 3000);
  });

  test('a planned timeout stays a timeout', () => {
    const due = catchUpAnswer({ index: 2, startedAt: T0, lastBotAnswerAt: T0 + 20000, step: step(0, 'timeout') });
    expect(due.catchingUp).toBe(true);
    expect(due.clientTimestamp).toBeGreaterThan(T0 + 20000);
  });
});

describe('turns', () => {
  const { turnAnswer, turnStartedAt, TURN_INTRO_MS, TURN_REVEAL_MS, TURN_THINK_MIN_MS, TURN_THINK_MAX_MS } = require('../../modules/quizBots/brain/pacing');

  test('the player goes first; the AI starts the moment they have answered', () => {
    expect(turnAnswer({ index: 1, lastBotAnswerAt: T0 + 8000, humanAnsweredAt: [T0 + 5000], step: step(3000) })).toEqual({ waitingForPlayer: true });
    const due = turnAnswer({ index: 1, lastBotAnswerAt: T0 + 8000, humanAnsweredAt: [T0 + 5000, T0 + 30000], step: step(3000) });
    expect(due.viewAt).toBe(T0 + 30000);
  });

  test.each([[0], [4000], [20000]])('nobody waits long (thinks %i ms)', (ms) => {
    const due = turnAnswer({ index: 0, humanAnsweredAt: [T0], step: step(ms) });
    expect(due.dueAt - T0).toBeGreaterThanOrEqual(TURN_THINK_MIN_MS);
    expect(due.dueAt - T0).toBeLessThanOrEqual(TURN_THINK_MAX_MS);
  });

  test('the AI turn never runs past its short clock', () => {
    // The AI's turn clock is short: running out of time ends it, a pick lands before.
    const { TURN_CLOCK_MS } = require('../../modules/quizBots/brain/pacing');
    expect(turnAnswer({ index: 0, humanAnsweredAt: [T0], step: step(null, 'timeout') }).dueAt).toBe(T0 + TURN_CLOCK_MS);
    expect(TURN_THINK_MAX_MS).toBeLessThan(TURN_CLOCK_MS);
    expect(turnAnswer({ index: 0, humanAnsweredAt: [T0], step: step(9200) }).dueAt - T0).toBeLessThan(TURN_CLOCK_MS);
  });

  test('each clock starts when the other side has played', () => {
    const latest = { questionId: 'q2', serverTimestamp: String(T0 + 50000) };
    expect(turnStartedAt({ startedAt: T0, latest, questionId: 'q2' })).toBe(T0 + 50000);
    expect(turnStartedAt({ startedAt: T0, latest, questionId: 'q3' })).toBe(T0 + 50000 + TURN_REVEAL_MS);
    expect(turnStartedAt({ startedAt: T0, latest: null, questionId: 'q1' })).toBe(T0 + TURN_INTRO_MS);
  });
});
