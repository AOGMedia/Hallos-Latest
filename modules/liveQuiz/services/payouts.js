const { v4: uuidv4 } = require('uuid');
const sequelize = require('../../../config/db');
const { isReady } = require('../storage/ensureTables');
const { setting } = require('../settings');
const { minorPerPoint } = require('../limits');
const gameRules = require('../rules/game');
const rules = require('../rules/payout');
const money = require('./money');
const store = require('./store');

/**
 * Paying out an ended quiz, as one job per episode:
 *   prizes            held rewards → winners' main wallets
 *   unused rewards    held rewards → back to the host
 *   registration fees held fees → the host's share to the host (Hallos keeps the rest)
 *
 * Everything for one episode happens in one transaction with the episode row
 * locked, so it all happens or none of it does. A settlement row marks the
 * episode paid; a second run (a retry, another server, the sweep) sees it and
 * stops. Every credit also has a unique idempotency key in live_quiz_payouts,
 * so the same prize can never be credited twice even if that check were missed.
 * Wallets are locked in a fixed order (user, then currency), so two jobs can
 * never deadlock on each other.
 *
 * Before committing, the books must balance: everything paid from the hold
 * (prizes before the fee, plus what goes back) equals what was held.
 */

const { select, run } = store;

async function settlementOf(episodeId, transaction) {
  const [row] = await select('SELECT * FROM live_quiz_settlements WHERE episode_id = :episodeId', { episodeId }, transaction);
  return row ?? null;
}

async function testUsersOf(episodeId, transaction) {
  const rows = await select('SELECT user_id FROM live_quiz_registrations WHERE episode_id = :episodeId AND is_test', { episodeId }, transaction);
  return rows.map((r) => Number(r.user_id));
}

/** The plan for one locked, ended episode: every credit to make and the summary. */
async function planFor(row, transaction) {
  const children = await store.loadChildren(row, transaction);
  const draft = store.toDraft(row, children);
  const hold = await money.currentHold(row.id, transaction);
  const people = gameRules.rankPeople(await require('../room/data').standings(row.id, transaction));
  const teams = gameRules.rankTeams(people, await require('../room/data').teamsOf(row.show_id, transaction));
  const rate = hold ? Number(hold.minor_per_point) : minorPerPoint(row.currency);
  const holdMinor = hold ? Number(hold.amount_minor) : 0;
  const currency = hold?.currency ?? row.currency;

  const plan = rules.planPayouts({
    people,
    teams,
    rewards: draft.rewards,
    kind: draft.kind,
    minorPerPoint: rate,
    holdMinor,
    feePercent: setting('reward_fee_percent'),
    testUserIds: await testUsersOf(row.id, transaction),
  });

  const payments = await select(
    "SELECT * FROM live_quiz_payments WHERE episode_id = :episodeId AND status = 'paid' ORDER BY id FOR UPDATE",
    { episodeId: row.id },
    transaction
  );
  const feePercent = setting('registration_fee_percent');
  const fees = rules.splitFees(payments, feePercent);

  const credits = [];
  for (const line of plan.lines) {
    if (!(line.amountMinor > 0)) continue;
    credits.push({
      ...line,
      currency,
      key: `${row.id}:${line.kind}:${line.position}:${line.userId}:${line.teamId ?? ''}`,
      description: line.kind === 'position' ? `Quiz prize, place ${line.position}: ${row.title}` : line.kind === 'team_pool' ? `Quiz team prize: ${row.title}` : `Quiz bonus for correct answers: ${row.title}`,
    });
  }
  if (plan.leftoverMinor > 0) {
    credits.push({
      userId: Number(row.host_id), kind: 'leftover', position: 0, teamId: null, points: 0,
      grossMinor: plan.leftoverMinor, feeMinor: 0, amountMinor: plan.leftoverMinor, currency,
      key: `${row.id}:leftover`, reference: `LQLEFT-${hold.id}`, description: `Unused quiz rewards returned: ${row.title}`,
    });
  }
  for (const [feeCurrency, f] of Object.entries(fees)) {
    if (!(f.hostMinor > 0)) continue;
    credits.push({
      userId: Number(row.host_id), kind: 'fees', position: 0, teamId: null, points: 0,
      grossMinor: f.hostMinor + f.feeMinor, feeMinor: f.feeMinor, amountMinor: f.hostMinor, currency: feeCurrency,
      key: `${row.id}:fees:${feeCurrency}`, reference: `LQFEES-${feeCurrency}-${row.id}`, description: `Entry fees, your share: ${row.title}`,
    });
  }

  // The books must balance before anything moves.
  const fromHold = plan.grossMinor + plan.leftoverMinor;
  if (hold ? fromHold !== holdMinor : plan.grossMinor > 0) {
    const error = new Error(`Payout doesn’t balance: ${fromHold} from a hold of ${holdMinor}.`);
    error.code = 'unbalanced';
    throw error;
  }

  const winners = [...rules.totalsByPerson(plan.lines).entries()].map(([userId, t]) => ({ userId, amount: t.amountMinor / 100, points: t.points }));
  const summary = {
    currency,
    held: holdMinor / 100,
    prizes: plan.paidMinor / 100,
    rewardFee: plan.feeMinor / 100,
    returned: plan.leftoverMinor / 100,
    winners: winners.length,
    entryFees: Object.fromEntries(Object.entries(fees).map(([c, f]) => [c, { host: f.hostMinor / 100, hallos: f.feeMinor / 100, payments: f.count }])),
    testPaymentsSkipped: payments.filter((p) => p.is_test).length,
    registrationFeePercent: feePercent,
  };
  return { hold, credits, payments, summary, winners };
}

/** Writes one credit: the wallet, its ledger row and the payout row. */
async function pay(row, credit, transaction) {
  const id = uuidv4();
  const reference = credit.reference ?? `LQPAY-${id}`;
  await money.credit(
    {
      userId: credit.userId,
      currency: credit.currency,
      amountMinor: credit.amountMinor,
      reference,
      description: credit.description,
      metadata: { kind: `live_quiz_${credit.kind}`, episodeId: row.id, payoutId: id, position: credit.position || undefined, points: credit.points || undefined },
    },
    transaction
  );
  await run(
    `INSERT INTO live_quiz_payouts (id, episode_id, user_id, kind, position, team_id, points, gross_minor, fee_minor, amount_minor, currency, ledger_reference, idempotency_key)
     VALUES (:id, :episodeId, :userId, :kind, :position, :teamId, :points, :grossMinor, :feeMinor, :amountMinor, :currency, :reference, :key)`,
    {
      id, episodeId: row.id, userId: credit.userId, kind: credit.kind, position: credit.position ?? 0, teamId: credit.teamId ?? null,
      points: credit.points ?? 0, grossMinor: credit.grossMinor, feeMinor: credit.feeMinor ?? 0, amountMinor: credit.amountMinor,
      currency: credit.currency, reference, key: credit.key,
    },
    transaction
  );
}

const byWalletOrder = (a, b) => a.userId - b.userId || a.currency.localeCompare(b.currency) || a.key.localeCompare(b.key);

/**
 * Pays out one ended episode. Safe to call any number of times, from anywhere.
 * Returns { status: 'paid' | 'already' | 'not_ended', summary? }. Throws on failure
 * (after recording it), so callers can log; nothing was paid in that case.
 */
async function settle(episodeId) {
  store.assertReady();
  let outcome;
  try {
    outcome = await sequelize.transaction(async (transaction) => {
      const row = await store.loadEpisode(episodeId, { transaction, lock: true });
      if (row.status !== 'ended') return { status: 'not_ended' };
      const existing = await settlementOf(row.id, transaction);
      if (existing?.status === 'paid') return { status: 'already', summary: existing.summary };

      const { hold, credits, payments, summary, winners } = await planFor(row, transaction);
      for (const credit of [...credits].sort(byWalletOrder)) await pay(row, credit, transaction);
      if (hold) await money.markPaid(hold.id, credits.find((c) => c.kind === 'leftover')?.reference, transaction);
      if (payments.length) {
        await run("UPDATE live_quiz_payments SET status = 'settled' WHERE id IN (:ids)", { ids: payments.map((p) => p.id) }, transaction);
      }
      await run(
        `INSERT INTO live_quiz_settlements (episode_id, status, summary, attempts, settled_at, updated_at)
         VALUES (:episodeId, 'paid', CAST(:summary AS JSONB), 1, NOW(), NOW())
         ON CONFLICT (episode_id) DO UPDATE SET status = 'paid', summary = EXCLUDED.summary, attempts = live_quiz_settlements.attempts + 1,
           last_error = NULL, settled_at = NOW(), updated_at = NOW()`,
        { episodeId: row.id, summary: JSON.stringify(summary) },
        transaction
      );
      await store.logActivity(row.id, null, 'paid_out', summary, transaction);
      transaction.afterCommit(() => tellEveryone(row, summary, winners));
      return { status: 'paid', summary };
    });
  } catch (error) {
    await recordFailure(episodeId, error);
    throw error;
  }
  return outcome;
}

async function recordFailure(episodeId, error) {
  const message = String(error?.message || error).slice(0, 500);
  console.error(`[LiveQuiz] Payout for ${episodeId} failed:`, message);
  await run(
    `INSERT INTO live_quiz_settlements (episode_id, status, attempts, last_error, updated_at)
     VALUES (:episodeId, 'failed', 1, :message, NOW())
     ON CONFLICT (episode_id) DO UPDATE SET attempts = live_quiz_settlements.attempts + 1, last_error = :message, updated_at = NOW()
     WHERE live_quiz_settlements.status = 'failed'`,
    { episodeId, message }
  ).catch((e) => console.error('[LiveQuiz] Recording a payout failure failed:', e.message));
}

function tellEveryone(row, summary, winners) {
  const notify = require('../notify');
  for (const w of winners) {
    notify.tellContestant(w.userId, row.id, 'won', { title: row.title, amount: w.amount, currency: summary.currency, points: w.points });
  }
  notify.tellHost(row.host_id, row.id, 'paid_out', { title: row.title, ...summary });
  require('../room/events').emit(row.id, 'paid_out', {});
}

/** Right after a quiz ends: pay out in the background (the sweep retries if this fails). */
function settleSoon(episodeId) {
  setImmediate(() => settle(episodeId).catch(() => {}));
}

/**
 * The sweep: ended quizzes with no paid settlement. A failed one is tried again
 * after a pause that grows with each attempt (1, 2, 4… up to 60 minutes).
 */
async function settleDue({ limit = 10 } = {}) {
  if (!isReady()) return 0;
  const rows = await select(
    `SELECT e.id FROM live_quiz_episodes e
       LEFT JOIN live_quiz_settlements s ON s.episode_id = e.id
      WHERE e.status = 'ended'
        AND (s.episode_id IS NULL
             OR (s.status = 'failed' AND s.updated_at <= NOW() - make_interval(mins => LEAST(60, POWER(2, LEAST(s.attempts, 6))::int))))
      ORDER BY e.ended_at NULLS FIRST LIMIT :limit`,
    { limit }
  );
  let paid = 0;
  for (const { id } of rows) {
    try {
      if ((await settle(id)).status === 'paid') paid += 1;
    } catch {
      // recorded; tried again later
    }
  }
  return paid;
}

const describeLine = (r) => ({
  kind: r.kind,
  position: Number(r.position) || null,
  points: Number(r.points),
  amount: Number(r.amount_minor) / 100,
  fee: Number(r.fee_minor) / 100,
  currency: r.currency,
});

/**
 * What the episode paid, for the results page: the state of the payout and
 * each person's winnings. The host also sees their own credits.
 */
async function resultsOf(episodeId) {
  const [settlement, rows] = await Promise.all([
    settlementOf(episodeId),
    select('SELECT * FROM live_quiz_payouts WHERE episode_id = :episodeId ORDER BY user_id, kind, position', { episodeId }),
  ]);
  const people = new Map();
  for (const r of rows) {
    if (r.kind === 'leftover' || r.kind === 'fees') continue;
    const p = people.get(Number(r.user_id)) ?? { userId: Number(r.user_id), amount: 0, points: 0, currency: r.currency, lines: [] };
    p.amount = Math.round((p.amount + Number(r.amount_minor) / 100) * 100) / 100;
    p.points = Math.round((p.points + Number(r.points)) * 100) / 100;
    p.lines.push(describeLine(r));
    people.set(p.userId, p);
  }
  return {
    status: settlement?.status === 'paid' ? 'paid' : 'pending',
    // A payout that failed is retried by the sweeper: say so instead of spinning.
    delayed: settlement?.status === 'failed',
    settledAt: settlement?.settled_at ?? null,
    summary: settlement?.status === 'paid' ? settlement.summary : null,
    winners: [...people.values()],
    host: rows.filter((r) => r.kind === 'leftover' || r.kind === 'fees').map(describeLine),
  };
}

/** For staff: the settlement and every credit, with names. */
async function forStaff(episodeId) {
  const [settlement, rows] = await Promise.all([
    settlementOf(episodeId),
    select(
      `SELECT p.*, u.firstname, u.lastname FROM live_quiz_payouts p LEFT JOIN "Users" u ON u.id = p.user_id
        WHERE p.episode_id = :episodeId ORDER BY p.kind, p.position, p.amount_minor DESC`,
      { episodeId }
    ),
  ]);
  if (!settlement && !rows.length) return null;
  return {
    status: settlement?.status ?? 'pending',
    attempts: settlement?.attempts ?? 0,
    error: settlement?.status === 'failed' ? settlement.last_error : null,
    settledAt: settlement?.settled_at ?? null,
    summary: settlement?.summary ?? null,
    lines: rows.map((r) => ({ ...describeLine(r), id: r.id, userId: r.user_id, name: [r.firstname, r.lastname].filter(Boolean).join(' ') || `User ${r.user_id}`, reference: r.ledger_reference })),
  };
}

/** Staff: try a failed payout again now. */
async function retry(episodeId) {
  store.assertReady();
  const existing = await settlementOf(episodeId);
  if (existing?.status === 'paid') return { status: 'already' };
  const row = await store.loadEpisode(episodeId);
  if (row.status !== 'ended') throw new (require('../errors').LiveQuizError)(409, 'Only ended quizzes are paid out.');
  try {
    return await settle(episodeId);
  } catch (error) {
    throw new (require('../errors').LiveQuizError)(409, `The payout didn’t go through: ${String(error.message).slice(0, 200)}`);
  }
}

module.exports = { settle, settleSoon, settleDue, resultsOf, forStaff, retry, planFor };
