/**
 * Who gets what when a quiz ends. Pure functions (no database, no settings
 * lookups), so every split can be unit tested.
 *
 * Money is worked out in minor units (kobo, cents) with whole numbers only.
 * Every conversion rounds down, and splits hand out the leftover units one by
 * one (largest remainder), so the parts always add up exactly and the total can
 * never be more than what was held. Whatever isn't won goes back to the host.
 *
 *   position prizes   the top places, in standings order. Only people who
 *                     scored: someone who answered nothing doesn't win a place.
 *   per-correct bonus paid for each correct answer.
 *   team pool         competitions: the winning team's members share it in
 *                     proportion to their points (0 points, nothing). Teams tied
 *                     on points split it equally. Nobody scored: nobody wins it.
 *   Hallos fee        the rewards fee setting (default 0%), taken from each prize.
 *
 * People registered with a test payment never win anything (their share stays
 * with the host), the same rule as everywhere else: test money never credits a
 * wallet.
 */

/** Points (up to 2 decimals) times `count`, to minor units, rounded down. */
function minorOf(points, minorPerPoint, count = 1) {
  const cents = BigInt(Math.round(Number(points) * 100)) * BigInt(count);
  return Number((cents * BigInt(minorPerPoint)) / 100n);
}

/**
 * Splits `total` minor units by `weights`, rounding down and handing the
 * remaining units to the largest remainders (earlier entries win ties).
 * The parts always add up to `total` exactly (or 0 if every weight is 0).
 */
function splitByWeight(total, weights) {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!(total > 0) || !(sum > 0)) return weights.map(() => 0);
  const big = BigInt(total);
  const bigSum = BigInt(sum);
  const parts = weights.map((w, i) => {
    const exact = big * BigInt(w);
    return { i, base: Number(exact / bigSum), rest: exact % bigSum };
  });
  let left = total - parts.reduce((s, p) => s + p.base, 0);
  const order = [...parts].sort((a, b) => (b.rest > a.rest ? 1 : b.rest < a.rest ? -1 : a.i - b.i));
  for (const p of order) {
    if (left <= 0) break;
    p.base += 1;
    left -= 1;
  }
  return parts.map((p) => p.base);
}

const feeOf = (gross, feePercent) => Math.floor((gross * Math.max(0, Math.min(100, Number(feePercent) || 0))) / 100);

/**
 * The payout plan.
 *   people       ranked standings (rules/game.rankPeople): userId, teamId, points, correct
 *   teams        ranked teams (rules/game.rankTeams): id, points
 *   rewards      { positions: [points...], perCorrect, teamPool }
 *   kind         'standard' | 'competition'
 *   minorPerPoint the rate the rewards were held at
 *   holdMinor    what is held (0 if nothing)
 *   feePercent   Hallos fee on rewards
 *   testUserIds  people who registered with test money
 * Returns { lines, grossMinor, feeMinor, paidMinor, leftoverMinor }.
 * Each line: { userId, kind, position, teamId, points, grossMinor, feeMinor, amountMinor }.
 * Throws if the prizes would cost more than the hold (nothing is paid then).
 */
function planPayouts({ people, teams = [], rewards, kind, minorPerPoint, holdMinor, feePercent = 0, testUserIds = [] }) {
  const test = new Set(testUserIds.map(Number));
  const eligible = people.filter((p) => !test.has(Number(p.userId)));
  const lines = [];
  const add = (person, lineKind, position, points, grossMinor, teamId = person.teamId ?? null) => {
    if (!(grossMinor > 0)) return;
    const fee = feeOf(grossMinor, feePercent);
    lines.push({ userId: Number(person.userId), kind: lineKind, position, teamId, points, grossMinor, feeMinor: fee, amountMinor: grossMinor - fee });
  };

  // Position prizes, to people who scored, in standings order.
  const scorers = eligible.filter((p) => p.points > 0);
  (rewards.positions || []).forEach((prize, i) => {
    const winner = scorers[i];
    if (winner) add(winner, 'position', i + 1, prize, minorOf(prize, minorPerPoint));
  });

  // The per-correct bonus.
  if (rewards.perCorrect > 0) {
    for (const p of eligible) {
      if (p.correct > 0) add(p, 'per_correct', 0, Math.round(rewards.perCorrect * p.correct * 100) / 100, minorOf(rewards.perCorrect, minorPerPoint, p.correct));
    }
  }

  // The team pool: the top team (or teams tied on points), shared by points.
  if (kind === 'competition' && rewards.teamPool > 0 && teams.length) {
    const top = Math.max(...teams.map((t) => t.points));
    if (top > 0) {
      const winners = teams.filter((t) => t.points === top);
      const pool = minorOf(rewards.teamPool, minorPerPoint);
      const perTeam = splitByWeight(pool, winners.map(() => 1));
      winners.forEach((team, t) => {
        const members = eligible.filter((p) => p.teamId === team.id && p.points > 0);
        const shares = splitByWeight(perTeam[t], members.map((m) => m.points));
        const teamPoints = rewards.teamPool / winners.length;
        members.forEach((m, j) => {
          const memberPoints = Math.round(((teamPoints * m.points) / members.reduce((s, x) => s + x.points, 0)) * 100) / 100;
          add(m, 'team_pool', 0, memberPoints, shares[j], team.id);
        });
      });
    }
  }

  const grossMinor = lines.reduce((s, l) => s + l.grossMinor, 0);
  const feeMinor = lines.reduce((s, l) => s + l.feeMinor, 0);
  const hold = Math.max(0, Number(holdMinor) || 0);
  if (grossMinor > hold) {
    const error = new Error(`The prizes (${grossMinor}) cost more than the held rewards (${hold}).`);
    error.code = 'over_hold';
    throw error;
  }
  return { lines, grossMinor, feeMinor, paidMinor: grossMinor - feeMinor, leftoverMinor: hold - grossMinor };
}

/**
 * Registration fees at the end: the host's share and Hallos's, per currency.
 * `payments`: [{ amount_minor, currency, is_test }] (paid ones). Test payments
 * credit nobody. Returns { [currency]: { hostMinor, feeMinor, count } }.
 */
function splitFees(payments, feePercent) {
  const byCurrency = {};
  for (const p of payments) {
    if (p.is_test) continue;
    const amount = Number(p.amount_minor);
    const fee = feeOf(amount, feePercent);
    const entry = (byCurrency[p.currency] ??= { hostMinor: 0, feeMinor: 0, count: 0 });
    entry.hostMinor += amount - fee;
    entry.feeMinor += fee;
    entry.count += 1;
  }
  return byCurrency;
}

/** Adds up each person's lines: Map(userId → { amountMinor, points, lines }). */
function totalsByPerson(lines) {
  const out = new Map();
  for (const l of lines) {
    const t = out.get(l.userId) ?? { amountMinor: 0, points: 0, lines: [] };
    t.amountMinor += l.amountMinor;
    t.points = Math.round((t.points + Number(l.points)) * 100) / 100;
    t.lines.push(l);
    out.set(l.userId, t);
  }
  return out;
}

module.exports = { minorOf, splitByWeight, feeOf, planPayouts, splitFees, totalsByPerson };
