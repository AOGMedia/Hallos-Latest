const rules = require('../../modules/liveQuiz/rules/game');
const gifts = require('../../modules/liveQuiz/rules/gifts');
const { publicRound, runSheet, boardSummary } = require('../../modules/liveQuiz/room/payloads');

const now = new Date('2026-12-10T12:00:00Z');
const later = (ms) => new Date(now.getTime() + ms);

describe('roles', () => {
  test('host, co-host, contestant and viewer', () => {
    expect(rules.roleOf({ userId: 1, hostId: 1, registrationStatus: 'confirmed' })).toBe('host');
    expect(rules.roleOf({ userId: 2, hostId: 1, cohost: true, registrationStatus: 'confirmed' })).toBe('cohost');
    expect(rules.roleOf({ userId: 2, hostId: 1, registrationStatus: 'confirmed' })).toBe('contestant');
    expect(rules.roleOf({ userId: 2, hostId: 1, registrationStatus: 'pending' })).toBe('viewer');
    expect(rules.roleOf({ userId: 2, hostId: 1 })).toBe('viewer');
    expect(rules.roleOf({ userId: '1', hostId: 1 })).toBe('host');
  });

  test('only the host and co-hosts run the game', () => {
    expect(rules.runsGame('host')).toBe(true);
    expect(rules.runsGame('cohost')).toBe(true);
    expect(rules.runsGame('contestant')).toBe(false);
    expect(rules.runsGame('viewer')).toBe(false);
  });
});

describe('points and turns', () => {
  test('points come from the difficulty, never negative', () => {
    const episode = { points_easy: 10, points_medium: 20, points_hard: 30 };
    expect(rules.pointsFor('easy', episode)).toBe(10);
    expect(rules.pointsFor('hard', episode)).toBe(30);
    expect(rules.pointsFor('medium', { points: { medium: 25 } })).toBe(25);
    expect(rules.pointsFor('easy', { points_easy: -5 })).toBe(0);
    expect(rules.pointsFor('unknown', episode)).toBe(0);
  });

  test('turn mode cycles through the teams in order', () => {
    const teams = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect([1, 2, 3, 4, 5].map((n) => rules.turnTeamFor(n, teams, true))).toEqual(['a', 'b', 'c', 'a', 'b']);
    expect(rules.turnTeamFor(1, teams, false)).toBeNull();
    expect(rules.turnTeamFor(1, [], true)).toBeNull();
  });

  test('remaining time never goes below zero', () => {
    expect(rules.remainingMs(later(4000), now)).toBe(4000);
    expect(rules.remainingMs(later(-4000), now)).toBe(0);
    expect(rules.remainingMs(null, now)).toBe(0);
  });
});

describe('going live', () => {
  const base = { status: 'open', startsAt: later(60 * 60_000).toISOString(), now, earlyMinutes: 30, noShowMinutes: 30 };
  test('only within the window', () => {
    expect(rules.goLiveBlock(base)).toMatch('30 minutes before');
    expect(rules.goLiveBlock({ ...base, startsAt: later(20 * 60_000).toISOString() })).toBeNull();
    expect(rules.goLiveBlock({ ...base, startsAt: later(-20 * 60_000).toISOString() })).toBeNull();
    expect(rules.goLiveBlock({ ...base, startsAt: later(-31 * 60_000).toISOString() })).toMatch('too late');
  });
  test('a cap on quizzes live at once, off unless staff set one', () => {
    expect(rules.liveAtOnceBlock({ liveNow: 500, max: 0 })).toBeNull();
    expect(rules.liveAtOnceBlock({ liveNow: 500, max: undefined })).toBeNull();
    expect(rules.liveAtOnceBlock({ liveNow: 2, max: 3 })).toBeNull();
    expect(rules.liveAtOnceBlock({ liveNow: 3, max: 3 })).toMatch('Too many quizzes are live right now');
    expect(rules.liveAtOnceBlock({ liveNow: 4, max: 3 })).toMatch('try again');
  });
  test('only open quizzes; live again is fine', () => {
    expect(rules.goLiveBlock({ ...base, status: 'awaiting_funds' })).toMatch('isn’t ready');
    expect(rules.goLiveBlock({ ...base, status: 'live' })).toBeNull();
  });
});

describe('push', () => {
  const ok = { status: 'live', paused: false, activeRound: null, nextQuestion: { id: 'q' } };
  test('allowed between questions', () => expect(rules.pushBlock(ok)).toBeNull());
  test('blocked while not live, paused, mid-question or out of questions', () => {
    expect(rules.pushBlock({ ...ok, status: 'open' })).toMatch('isn’t live');
    expect(rules.pushBlock({ ...ok, paused: true })).toMatch('Resume');
    expect(rules.pushBlock({ ...ok, activeRound: { status: 'open' } })).toMatch('Finish or skip');
    expect(rules.pushBlock({ ...ok, nextQuestion: null })).toMatch('Every question');
    expect(rules.pushBlock({ ...ok, playersJoined: 0 })).toMatch('Nobody has joined');
    expect(rules.pushBlock({ ...ok, playersJoined: 1 })).toBeNull();
  });
});

describe('pick', () => {
  const round = { status: 'open', open_to_all: false };
  const hand = { state: 'up', team_id: 't1' };
  const ok = { status: 'live', paused: false, round, hand, turnTeamId: null };
  test('a raised hand on an open question', () => expect(rules.pickBlock(ok)).toBeNull());
  test('not while someone answers, or with no hand up', () => {
    expect(rules.pickBlock({ ...ok, round: { status: 'answering' } })).toMatch('Someone is answering');
    expect(rules.pickBlock({ ...ok, round: null })).toMatch('no open question');
    expect(rules.pickBlock({ ...ok, hand: { state: 'down' } })).toMatch('isn’t up');
    expect(rules.pickBlock({ ...ok, hand: null })).toMatch('isn’t up');
    expect(rules.pickBlock({ ...ok, paused: true })).toMatch('Resume');
  });
  test('turn mode: only the turn team, unless opened to everyone', () => {
    expect(rules.pickBlock({ ...ok, turnTeamId: 't2' })).toMatch('another team');
    expect(rules.pickBlock({ ...ok, turnTeamId: 't1' })).toBeNull();
    expect(rules.pickBlock({ ...ok, turnTeamId: 't2', round: { ...round, open_to_all: true } })).toBeNull();
  });
});

describe('hands', () => {
  const ok = { role: 'contestant', round: { status: 'open' }, paused: false, attempted: false };
  test('contestants on an active question', () => {
    expect(rules.handBlock(ok)).toBeNull();
    expect(rules.handBlock({ ...ok, round: { status: 'answering' } })).toBeNull();
  });
  test('viewers, co-hosts and the host can’t; nor after the question closed or after answering', () => {
    expect(rules.handBlock({ ...ok, role: 'viewer' })).toMatch('Only contestants');
    expect(rules.handBlock({ ...ok, role: 'cohost' })).toMatch('Only contestants');
    expect(rules.handBlock({ ...ok, role: 'host' })).toMatch('Only contestants');
    expect(rules.handBlock({ ...ok, round: { status: 'won' } })).toMatch('no open question');
    expect(rules.handBlock({ ...ok, attempted: true })).toMatch('had your turn');
    expect(rules.handBlock({ ...ok, paused: true })).toMatch('paused');
  });
});

describe('answers', () => {
  const round = { status: 'answering', answerer_id: 7, answer_deadline_at: later(5000).toISOString() };
  const ok = { role: 'contestant', round, userId: 7, paused: false, now };
  test('only the picked contestant, in time', () => {
    expect(rules.answerBlock(ok)).toBeNull();
    expect(rules.answerBlock({ ...ok, userId: 8 })).toMatch('not your turn');
    expect(rules.answerBlock({ ...ok, role: 'viewer' })).toMatch('Only contestants');
    expect(rules.answerBlock({ ...ok, round: { ...round, status: 'open' } })).toMatch('not your turn');
    expect(rules.answerBlock({ ...ok, paused: true })).toMatch('paused');
  });
  test('a little network grace, then too late', () => {
    expect(rules.answerBlock({ ...ok, now: later(5000 + rules.ANSWER_GRACE_MS - 1) })).toBeNull();
    expect(rules.answerBlock({ ...ok, now: later(5000 + rules.ANSWER_GRACE_MS + 1) })).toMatch('Time ran out');
  });
  test('answer input is cleaned', () => {
    expect(rules.cleanAnswer({ roundId: 'r', option: 2 })).toEqual({ roundId: 'r', option: 2 });
    expect(rules.cleanAnswer({ roundId: 'r', option: '1' })).toEqual({ roundId: 'r', option: 1 });
    expect(rules.cleanAnswer({ roundId: 'r', option: 5 }).error).toBeTruthy();
    expect(rules.cleanAnswer({ roundId: 'r', option: 1.5 }).error).toBeTruthy();
    expect(rules.cleanAnswer({ option: 1 }).error).toBeTruthy();
  });
});

describe('standings', () => {
  const p = (userId, points, correct, answerMs, registeredAt, teamId = null) => ({ userId, points, correct, answerMs, registeredAt, teamId, answered: correct });
  test('points, then correct answers, then less time, then earlier registration', () => {
    const ranked = rules.rankPeople([
      p(1, 20, 1, 3000, '2026-12-01'),
      p(2, 30, 1, 9000, '2026-12-02'),
      p(3, 20, 2, 9000, '2026-12-03'),
      p(4, 20, 1, 2000, '2026-12-04'),
      p(5, 20, 1, 2000, '2026-12-01'),
    ]);
    expect(ranked.map((r) => r.userId)).toEqual([2, 3, 5, 4, 1]);
    expect(ranked.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  test('teams add up their members, empty teams still show', () => {
    const teams = [
      { id: 'a', name: 'A', position: 1 },
      { id: 'b', name: 'B', position: 2 },
      { id: 'c', name: 'C', position: 3 },
    ];
    const ranked = rules.rankTeams([p(1, 10, 1, 0, 'x', 'a'), p(2, 30, 1, 0, 'x', 'b'), p(3, 10, 1, 0, 'x', 'a'), p(4, 5, 1, 0, 'x', null)], teams);
    expect(ranked.map((t) => [t.id, t.points, t.members, t.rank])).toEqual([
      ['b', 30, 1, 1],
      ['a', 20, 2, 2],
      ['c', 0, 0, 3],
    ]);
  });
});

describe('ending', () => {
  test('a quiz nobody runs pays out from half played, otherwise refunds', () => {
    expect(rules.abandonOutcome(5, 10)).toBe('end');
    expect(rules.abandonOutcome(4, 10)).toBe('cancel');
    expect(rules.abandonOutcome(3, 5)).toBe('end');
    expect(rules.abandonOutcome(0, 0)).toBe('cancel');
  });
  test('only the host ends early; a co-host at the last question', () => {
    expect(rules.endBlock({ role: 'host', played: 1, total: 10 })).toBeNull();
    expect(rules.endBlock({ role: 'cohost', played: 9, total: 10 })).toMatch('Only the host');
    expect(rules.endBlock({ role: 'cohost', played: 10, total: 10 })).toBeNull();
    expect(rules.endBlock({ role: 'contestant', played: 10, total: 10 })).toMatch('Only the host');
  });
});

describe('moderation input', () => {
  test('actions, people and slow mode steps', () => {
    expect(rules.cleanModeration({ action: 'mute_chat', userId: '12' })).toEqual({ action: 'mute_chat', userId: 12 });
    expect(rules.cleanModeration({ action: 'slow_mode', seconds: 10 })).toEqual({ action: 'slow_mode', seconds: 10 });
    expect(rules.cleanModeration({ action: 'mute_all' })).toEqual({ action: 'mute_all' });
    expect(rules.cleanModeration({ action: 'slow_mode', seconds: 7 }).error).toBeTruthy();
    expect(rules.cleanModeration({ action: 'remove' }).error).toBeTruthy();
    expect(rules.cleanModeration({ action: 'ban_forever', userId: 1 }).error).toBeTruthy();
  });
});

describe('what the room sees', () => {
  const question = { id: 'q', text: 'Capital of Ghana?', options: ['Accra', 'Kumasi'], correct_index: 0, difficulty: 'easy', seconds: 20, position: 1 };
  const round = (status) => ({ id: 'r', number: 1, status, points: 10, seconds: 20, opened_at: now, deadline_at: later(20000) });

  test('the answer is never in an open or answering round', () => {
    for (const status of ['open', 'answering']) {
      const seen = publicRound(round(status), question);
      expect(seen).not.toHaveProperty('correctIndex');
      expect(JSON.stringify(seen)).not.toContain('correct');
    }
  });

  test('the answer shows once the round is closed', () => {
    for (const status of ['won', 'timed_out', 'skipped']) expect(publicRound(round(status), question).correctIndex).toBe(0);
  });

  test('the host’s run sheet has the answers', () => {
    const sheet = runSheet({ current: question, next: { ...question, id: 'q2', correct_index: 1 }, played: 0, total: 2 });
    expect(sheet.current.correctIndex).toBe(0);
    expect(sheet.next.correctIndex).toBe(1);
  });

  test('the leaderboard event stays small', () => {
    const people = Array.from({ length: 50 }, (_, i) => ({ rank: i + 1, userId: i, name: `P${i}`, teamId: null, points: 50 - i, correct: 1 }));
    const summary = boardSummary(people, [], 5);
    expect(summary.people).toHaveLength(5);
    expect(JSON.stringify(summary).length).toBeLessThan(1000);
  });
});

describe('gifts', () => {
  test('priced in points at the point value, never below one minor unit', () => {
    const rocket = gifts.giftByCode('rocket');
    expect(gifts.priceMinor(rocket, 140000)).toBe(140000);
    expect(gifts.priceMinor(gifts.giftByCode('spark'), 100)).toBe(10);
    expect(gifts.priceMinor({ points: 0.001 }, 100)).toBe(1);
    expect(gifts.giftByCode('nope')).toBeNull();
  });
  test('host share rounds down; the fee keeps the rest', () => {
    expect(gifts.hostShareMinor(1001, 80)).toBe(800);
    expect(gifts.hostShareMinor(1000, 150)).toBe(1000);
    expect(gifts.hostShareMinor(1000, -5)).toBe(0);
  });
  test('the quiz currency pays first', () => {
    expect(gifts.payOrder('NGN')).toEqual(['NGN', 'USD']);
    expect(gifts.payOrder('USD')).toEqual(['USD', 'NGN']);
  });
  test('idempotency keys', () => {
    expect(gifts.cleanKey('abc12345')).toBe('abc12345');
    expect(gifts.cleanKey('short')).toBeNull();
    expect(gifts.cleanKey('bad key with spaces')).toBeNull();
    expect(gifts.cleanKey(12345678)).toBeNull();
  });

  test('a host’s own amount: 1 point up to the limit, two decimals at most', () => {
    expect(gifts.cleanPoints(25, 1000)).toBe(25);
    expect(gifts.cleanPoints('12.5', 1000)).toBe(12.5);
    expect(gifts.cleanPoints(1000, 1000)).toBe(1000);
    for (const bad of [0, 0.5, -3, 1.234, 1001, 'lots', '', null, undefined, NaN, Infinity]) expect(gifts.cleanPoints(bad, 1000)).toBeNull();
    // Priced like any gift: points at the point value.
    expect(gifts.priceMinor({ points: 25 }, 100)).toBe(2500);
  });
});
