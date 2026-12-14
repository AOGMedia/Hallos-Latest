const { accountFrom } = require('../../modules/liveQuiz/room/video');

/** Which GetStream account the quiz rooms use. */
describe('quiz video account', () => {
  const shared = { STREAM_API_KEY: 'live-key', STREAM_API_SECRET: 'live-secret' };

  test('uses the quiz classes’ own account when both its keys are set', () => {
    expect(accountFrom({ ...shared, LIVE_QUIZ_STREAM_API_KEY: 'quiz-key', LIVE_QUIZ_STREAM_API_SECRET: 'quiz-secret' })).toEqual({
      key: 'quiz-key',
      secret: 'quiz-secret',
      account: 'quiz',
    });
  });

  test('falls back to the live classes’ account when its keys are not set', () => {
    expect(accountFrom(shared)).toEqual({ key: 'live-key', secret: 'live-secret', account: 'shared', halfSet: false });
  });

  test('half a pair is ignored, so quizzes never get a key without its secret', () => {
    expect(accountFrom({ ...shared, LIVE_QUIZ_STREAM_API_KEY: 'quiz-key' })).toMatchObject({ key: 'live-key', account: 'shared', halfSet: true });
    expect(accountFrom({ ...shared, LIVE_QUIZ_STREAM_API_SECRET: 'quiz-secret' })).toMatchObject({ key: 'live-key', account: 'shared', halfSet: true });
  });

  test('blank values (spaces from a copy and paste) count as not set', () => {
    expect(accountFrom({ ...shared, LIVE_QUIZ_STREAM_API_KEY: '  ', LIVE_QUIZ_STREAM_API_SECRET: ' ' })).toMatchObject({ account: 'shared' });
    expect(accountFrom({ ...shared, LIVE_QUIZ_STREAM_API_KEY: ' quiz-key ', LIVE_QUIZ_STREAM_API_SECRET: 'quiz-secret\n' })).toMatchObject({
      key: 'quiz-key',
      secret: 'quiz-secret',
      account: 'quiz',
    });
  });

  test('with neither account set, there is no video and the quiz plays without it', () => {
    expect(accountFrom({})).toMatchObject({ key: undefined, secret: undefined, account: 'shared' });
  });
});
