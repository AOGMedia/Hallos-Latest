const { answerSeconds, totalSeconds } = require('../../services/answerTime');

describe('how long an answer took', () => {
  test('the server measures it; an app cannot claim to be faster', () => {
    expect(answerSeconds({ claimed: 0, measured: 4.2 })).toBe(4.2);
    expect(answerSeconds({ claimed: 4.1, measured: 4.2 })).toBe(4.2);
  });
  test('answers saved up while offline keep the time the app saw', () => {
    expect(answerSeconds({ claimed: 6.5, measured: -2 })).toBe(6.5);
  });
  test('question 1 allows for a slow phone, but only so far', () => {
    expect(answerSeconds({ claimed: 2, measured: 4, slack: 3 })).toBe(2);
    expect(answerSeconds({ claimed: 0, measured: 8, slack: 3 })).toBe(5);
  });
  test('running out of time is the full ten seconds, and nothing is above it or below zero', () => {
    expect(answerSeconds({ timedOut: true, claimed: 1, measured: 1 })).toBe(10);
    expect(answerSeconds({ claimed: 99, measured: 99 })).toBe(10);
    expect(answerSeconds({ claimed: NaN, measured: -5 })).toBe(0);
  });
});

describe('a player\'s total', () => {
  test('adds up, without rounding drift', () => {
    expect(totalSeconds({ answers: [1, 2, 3], answerTimes: [0.1, 0.2, 3] })).toBe(3.3);
  });
  test('is unknown when any answer has no time', () => {
    expect(totalSeconds({ answers: [1, 2], answerTimes: [3] })).toBeNull();
    expect(totalSeconds({ answers: [1] })).toBeNull();
    expect(totalSeconds({ answers: [], answerTimes: [] })).toBeNull();
  });
});
