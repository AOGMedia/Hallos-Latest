const { createWatch, details, THRESHOLD, WINDOW_MS } = require('../../modules/liveQuiz/room/trouble');
const { ALERTS } = require('../../services/staffAlertService');

/** Staff hear when quiz rooms keep failing to reach GetStream, and not for one blip. */
describe('quiz video trouble alert', () => {
  let clock;
  let sent;
  const watch = (account = 'quiz') => createWatch({ notify: (key, d) => sent.push({ key, ...d }), account: () => account, now: () => clock });

  beforeEach(() => {
    clock = 1_000_000;
    sent = [];
  });

  test('is a real alert staff can turn on, for people who run quiz classes', () => {
    expect(ALERTS['livequiz.video_trouble']).toMatchObject({ permission: 'livequiz.manage', path: '/quiz-classes?tab=live' });
  });

  test('a few failures are left alone; the fifth in five minutes raises it once', () => {
    const w = watch();
    for (let i = 1; i < THRESHOLD; i++) expect(w.record('event', { episodeId: 'a', message: 'busy' })).toBe(false);
    expect(sent).toHaveLength(0);
    expect(w.record('call', { episodeId: 'b', message: 'Too many requests' })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].key).toBe('livequiz.video_trouble');
    // More failures straight after don't raise it again.
    for (let i = 0; i < 20; i++) w.record('event', { episodeId: 'a' });
    expect(sent).toHaveLength(1);
  });

  test('failures spread over a long night never add up to an alert', () => {
    const w = watch();
    for (let i = 0; i < 30; i++) {
      w.record('event', { episodeId: 'a' });
      clock += WINDOW_MS / (THRESHOLD - 1) + 1;
    }
    expect(sent).toHaveLength(0);
  });

  test('raises again once a quiet window has passed and trouble is still there', () => {
    const w = watch();
    for (let i = 0; i < THRESHOLD; i++) w.record('event', { episodeId: 'a' });
    clock += WINDOW_MS + 1;
    for (let i = 0; i < THRESHOLD; i++) w.record('event', { episodeId: 'a' });
    expect(sent).toHaveLength(2);
  });

  test('the email says what failed, on which account, and that quizzes carry on', () => {
    const now = 0;
    const failures = [
      { at: now, kind: 'event', episodeId: 'a', message: 'busy' },
      { at: now, kind: 'event', episodeId: 'b', message: 'busy' },
      { at: now, kind: 'call', episodeId: 'b', message: 'Too many requests' },
    ];
    const { title, lines } = details(failures, 'quiz', WINDOW_MS);
    expect(title).toBe('Quiz rooms are having trouble with live video');
    expect(lines).toEqual([
      '2 quiz updates didn’t reach GetStream in the last 5 minutes, even after retrying.',
      '1 room couldn’t open its video call.',
      'Quizzes affected: 2.',
      'Video account: the quiz classes’ own GetStream account.',
      'Last error: Too many requests',
      'Quizzes keep running: phones check the room every few seconds instead. Check the GetStream dashboard for limits or an outage.',
    ]);
    expect(details(failures, 'shared', WINDOW_MS).lines).toContain('Video account: the live classes’ GetStream account (shared).');
    expect([title, ...lines].join(' ')).not.toMatch(/—/); // no em dashes in staff copy
  });

  test('a broken notifier never breaks the room', () => {
    const w = createWatch({ notify: () => { throw new Error('mail down'); }, now: () => clock, threshold: 1 });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => w.record('event', { episodeId: 'a' })).not.toThrow();
    console.error.mockRestore();
  });
});
