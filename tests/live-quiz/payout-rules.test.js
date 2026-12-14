const { minorOf, splitByWeight, feeOf, planPayouts, splitFees, totalsByPerson } = require('../../modules/liveQuiz/rules/payout');
const { rankPeople, rankTeams } = require('../../modules/liveQuiz/rules/game');
const { pointsToMinor, rewardPoints } = require('../../modules/liveQuiz/rules/quizClass');

const NGN = 140000; // ₦1,400 a point, in kobo
const person = (userId, points, correct, extra = {}) => ({
  userId, points, correct, answered: correct, answerMs: 1000, registeredAt: `2026-12-01T10:00:0${userId % 10}Z`, teamId: null, ...extra,
});
const sum = (lines) => lines.reduce((s, l) => s + l.amountMinor, 0);

describe('money helpers', () => {
  test('points to minor units round down and are exact for big values', () => {
    expect(minorOf(5, NGN)).toBe(700000);
    expect(minorOf(0.01, 1)).toBe(0);
    expect(minorOf(0.5, 1)).toBe(0); // half a cent rounds down
    expect(minorOf(2.5, 100, 3)).toBe(750);
    expect(minorOf(1_000_000, NGN)).toBe(140_000_000_000);
  });

  test('splits add up exactly, leftover units go to the largest remainders', () => {
    expect(splitByWeight(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(splitByWeight(10, [30, 10])).toEqual([8, 2]);
    expect(splitByWeight(7, [0, 0])).toEqual([0, 0]);
    expect(splitByWeight(0, [3, 4])).toEqual([0, 0]);
    for (const [total, weights] of [[999, [7, 13, 29]], [1, [1, 1, 1, 1]], [123457, [1, 2, 3, 4, 5]]]) {
      expect(splitByWeight(total, weights).reduce((a, b) => a + b, 0)).toBe(total);
    }
  });

  test('fees round down and stay within 0 to 100 percent', () => {
    expect(feeOf(1000, 20)).toBe(200);
    expect(feeOf(999, 20)).toBe(199);
    expect(feeOf(1000, 0)).toBe(0);
    expect(feeOf(1000, -5)).toBe(0);
    expect(feeOf(1000, 150)).toBe(1000);
  });
});

describe('position prizes and the per-correct bonus', () => {
  const rewards = { positions: [5, 3, 1], perCorrect: 0.5, teamPool: 0 };
  const hold = (questions) => pointsToMinor(rewardPoints(rewards, questions, 'standard'), NGN);

  test('the top places win their prize and every correct answer earns the bonus', () => {
    const people = rankPeople([person(1, 30, 3), person(2, 20, 2), person(3, 10, 1), person(4, 0, 0)]);
    const plan = planPayouts({ people, rewards, kind: 'standard', minorPerPoint: NGN, holdMinor: hold(6) });
    const byUser = totalsByPerson(plan.lines);
    expect(byUser.get(1).amountMinor).toBe(minorOf(5, NGN) + minorOf(0.5, NGN, 3));
    expect(byUser.get(2).amountMinor).toBe(minorOf(3, NGN) + minorOf(0.5, NGN, 2));
    expect(byUser.get(3).amountMinor).toBe(minorOf(1, NGN) + minorOf(0.5, NGN, 1));
    expect(byUser.has(4)).toBe(false);
    expect(plan.paidMinor).toBe(sum(plan.lines));
    expect(plan.leftoverMinor).toBe(hold(6) - plan.grossMinor);
    // 6 questions could be answered, only 6 were: the bonus is paid in full, nothing is left of it.
    expect(plan.leftoverMinor).toBe(0);
  });

  test('nobody who scored nothing wins a place; unwon places go back to the host', () => {
    const people = rankPeople([person(1, 10, 1), person(2, 0, 0), person(3, 0, 0)]);
    const plan = planPayouts({ people, rewards, kind: 'standard', minorPerPoint: NGN, holdMinor: hold(5) });
    expect(plan.lines.filter((l) => l.kind === 'position')).toEqual([expect.objectContaining({ userId: 1, position: 1 })]);
    expect(plan.leftoverMinor).toBe(hold(5) - minorOf(5, NGN) - minorOf(0.5, NGN));
  });

  test('nobody played: everything goes back', () => {
    const plan = planPayouts({ people: [], rewards, kind: 'standard', minorPerPoint: NGN, holdMinor: hold(5) });
    expect(plan.lines).toEqual([]);
    expect(plan.leftoverMinor).toBe(hold(5));
  });

  test('ties follow the standings order (correct answers, then speed)', () => {
    const people = rankPeople([person(1, 20, 1, { answerMs: 9000 }), person(2, 20, 1, { answerMs: 3000 })]);
    const plan = planPayouts({ people, rewards: { positions: [5, 3], perCorrect: 0, teamPool: 0 }, kind: 'standard', minorPerPoint: NGN, holdMinor: minorOf(8, NGN) });
    expect(plan.lines.find((l) => l.position === 1).userId).toBe(2);
  });

  test('test registrations never win; the next scorer takes the place', () => {
    const people = rankPeople([person(1, 30, 3), person(2, 20, 2)]);
    const plan = planPayouts({ people, rewards, kind: 'standard', minorPerPoint: NGN, holdMinor: hold(5), testUserIds: [1] });
    expect(plan.lines.some((l) => l.userId === 1)).toBe(false);
    expect(plan.lines.find((l) => l.position === 1).userId).toBe(2);
  });

  test('the Hallos fee comes off each prize', () => {
    const people = rankPeople([person(1, 30, 1)]);
    const plan = planPayouts({ people, rewards: { positions: [1], perCorrect: 0, teamPool: 0 }, kind: 'standard', minorPerPoint: 100, holdMinor: 100, feePercent: 10 });
    expect(plan.lines[0]).toMatchObject({ grossMinor: 100, feeMinor: 10, amountMinor: 90 });
    expect(plan.feeMinor).toBe(10);
    expect(plan.leftoverMinor).toBe(0);
  });

  test('never pays more than was held', () => {
    const people = rankPeople([person(1, 30, 3)]);
    expect(() => planPayouts({ people, rewards, kind: 'standard', minorPerPoint: NGN, holdMinor: 100 })).toThrow(/cost more than the held/);
    expect(() => planPayouts({ people, rewards, kind: 'standard', minorPerPoint: NGN, holdMinor: 0 })).toThrow(expect.objectContaining({ code: 'over_hold' }));
  });

  test('odd rates and fractions never go over the hold', () => {
    const odd = { positions: [3.33, 2.22, 1.11], perCorrect: 0.07, teamPool: 0 };
    const rate = 137; // a dollar-ish point
    const people = rankPeople([person(1, 50, 4), person(2, 40, 3), person(3, 30, 3)]);
    const holdMinor = pointsToMinor(rewardPoints(odd, 10, 'standard'), rate);
    const plan = planPayouts({ people, rewards: odd, kind: 'standard', minorPerPoint: rate, holdMinor });
    expect(plan.grossMinor).toBeLessThanOrEqual(holdMinor);
    expect(plan.leftoverMinor + plan.grossMinor).toBe(holdMinor);
  });
});

describe('the team pool', () => {
  const owls = { id: 'owls', name: 'Owls', position: 1 };
  const eagles = { id: 'eagles', name: 'Eagles', position: 2 };
  const rewards = { positions: [], perCorrect: 0, teamPool: 10 };
  const ranked = (list) => {
    const people = rankPeople(list);
    return { people, teams: rankTeams(people, [owls, eagles]) };
  };

  test('the winning team shares it by points; members on 0 get nothing', () => {
    const { people, teams } = ranked([
      person(1, 30, 2, { teamId: 'owls' }),
      person(2, 10, 1, { teamId: 'owls' }),
      person(3, 0, 0, { teamId: 'owls' }),
      person(4, 20, 1, { teamId: 'eagles' }),
    ]);
    const plan = planPayouts({ people, teams, rewards, kind: 'competition', minorPerPoint: 100, holdMinor: 1000 });
    const byUser = totalsByPerson(plan.lines);
    expect(byUser.get(1).amountMinor).toBe(750);
    expect(byUser.get(2).amountMinor).toBe(250);
    expect(byUser.has(3)).toBe(false);
    expect(byUser.has(4)).toBe(false);
    expect(plan.leftoverMinor).toBe(0);
    expect(byUser.get(1).points).toBe(7.5);
  });

  test('tied teams split it equally', () => {
    const { people, teams } = ranked([person(1, 20, 1, { teamId: 'owls' }), person(2, 10, 1, { teamId: 'eagles' }), person(3, 10, 1, { teamId: 'eagles' })]);
    const plan = planPayouts({ people, teams, rewards, kind: 'competition', minorPerPoint: 100, holdMinor: 1000 });
    const byUser = totalsByPerson(plan.lines);
    expect(byUser.get(1).amountMinor).toBe(500);
    expect(byUser.get(2).amountMinor + byUser.get(3).amountMinor).toBe(500);
  });

  test('no team scored: nobody wins it', () => {
    const { people, teams } = ranked([person(1, 0, 0, { teamId: 'owls' }), person(2, 0, 0, { teamId: 'eagles' })]);
    const plan = planPayouts({ people, teams, rewards, kind: 'competition', minorPerPoint: 100, holdMinor: 1000 });
    expect(plan.lines).toEqual([]);
    expect(plan.leftoverMinor).toBe(1000);
  });

  test('a standard quiz never pays a team pool', () => {
    const { people, teams } = ranked([person(1, 20, 1, { teamId: 'owls' })]);
    const plan = planPayouts({ people, teams, rewards, kind: 'standard', minorPerPoint: 100, holdMinor: 1000 });
    expect(plan.lines).toEqual([]);
  });

  test('prizes, bonus and pool together add up and stay inside the hold', () => {
    const all = { positions: [5, 3, 1], perCorrect: 1, teamPool: 7 };
    const { people, teams } = ranked([
      person(1, 30, 2, { teamId: 'owls' }),
      person(2, 20, 1, { teamId: 'eagles' }),
      person(3, 10, 1, { teamId: 'owls' }),
    ]);
    const holdMinor = pointsToMinor(rewardPoints(all, 6, 'competition'), NGN);
    const plan = planPayouts({ people, teams, rewards: all, kind: 'competition', minorPerPoint: NGN, holdMinor });
    expect(plan.grossMinor + plan.leftoverMinor).toBe(holdMinor);
    const pool = plan.lines.filter((l) => l.kind === 'team_pool');
    expect(pool.reduce((s, l) => s + l.grossMinor, 0)).toBe(minorOf(7, NGN));
    expect(pool.map((l) => l.userId).sort()).toEqual([1, 3]);
  });
});

describe('registration fees', () => {
  test('the host gets their share per currency; test payments credit nobody', () => {
    const fees = splitFees(
      [
        { amount_minor: 700000, currency: 'NGN', is_test: false },
        { amount_minor: 700000, currency: 'NGN', is_test: false },
        { amount_minor: 500, currency: 'USD', is_test: false },
        { amount_minor: 500, currency: 'USD', is_test: true },
      ],
      20
    );
    expect(fees.NGN).toEqual({ hostMinor: 1120000, feeMinor: 280000, count: 2 });
    expect(fees.USD).toEqual({ hostMinor: 400, feeMinor: 100, count: 1 });
  });

  test('a fee that doesn’t divide evenly rounds in the host’s favour', () => {
    expect(splitFees([{ amount_minor: 999, currency: 'USD', is_test: false }], 20).USD).toEqual({ hostMinor: 800, feeMinor: 199, count: 1 });
  });
});
