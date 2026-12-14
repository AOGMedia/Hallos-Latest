const { accountFrom, retryable, withRetry } = require('../../modules/liveQuiz/room/video');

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

/** A busy GetStream turns a quiz event away; it's sent again a moment later. */
describe('sending again when GetStream is busy', () => {
  const refused = (code) => Object.assign(new Error('refused'), { metadata: { responseCode: code } });

  test('only "too many requests" and GetStream’s own errors are worth another try', () => {
    expect(retryable(refused(429))).toBe(true);
    expect(retryable(refused(503))).toBe(true);
    expect(retryable({ status: 500 })).toBe(true);
    expect(retryable(refused(400))).toBe(false); // a bad request stays bad
    expect(retryable(refused(401))).toBe(false); // wrong keys: retrying won't help
    expect(retryable(new Error('socket hang up'))).toBe(false);
    expect(retryable(undefined)).toBe(false);
  });

  test('tries again after a refusal and returns what GetStream said', async () => {
    const send = jest.fn().mockRejectedValueOnce(refused(429)).mockResolvedValueOnce('sent');
    await expect(withRetry(send, [1, 1])).resolves.toBe('sent');
    expect(send).toHaveBeenCalledTimes(2);
  });

  test('gives up after the last wait, with the last error', async () => {
    const send = jest.fn().mockRejectedValue(refused(503));
    await expect(withRetry(send, [1, 1])).rejects.toMatchObject({ metadata: { responseCode: 503 } });
    expect(send).toHaveBeenCalledTimes(3);
  });

  test('does not repeat a request GetStream turned down for good', async () => {
    const send = jest.fn().mockRejectedValue(refused(400));
    await expect(withRetry(send, [1, 1])).rejects.toThrow('refused');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
