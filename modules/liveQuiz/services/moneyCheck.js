const { isReady } = require('../storage/ensureTables');
const rules = require('../rules/moneyCheck');
const store = require('./store');

/**
 * The daily money check (see rules/moneyCheck.js for what must add up). It only
 * reads the money tables, so it can never change anyone's balance. Each run is
 * saved; if anything is off, staff who turned on the "quiz money check" alert
 * get an email, and the admin's Live now screen shows the problems.
 *
 * Looked at: every hold still held, and everything settled in the last 7 days
 * (older quizzes were checked on earlier days and can't change any more).
 */
const RECENT_DAYS = 7;
const { select, run } = store;

async function holdsToCheck() {
  return select(
    `SELECT x.id, x.episode_id AS "episodeId", s.title, x.status, x.amount_minor AS "amountMinor", x.currency,
            e.status AS "episodeStatus", e.ended_at AS "endedAt", st.status AS "settlementStatus",
            (SELECT COALESCE(SUM(f.amount), 0) FROM financial_transactions f WHERE f.reference = x.hold_reference) AS "holdLedgerMinor",
            (SELECT COALESCE(SUM(f.amount), 0) FROM financial_transactions f WHERE f.reference = 'LQREL-' || x.id::text) AS "releaseLedgerMinor",
            (SELECT COALESCE(SUM(CASE WHEN p.kind = 'leftover' THEN p.amount_minor ELSE p.gross_minor END), 0)
               FROM live_quiz_payouts p WHERE p.episode_id = x.episode_id AND p.kind <> 'fees') AS "fromHoldMinor",
            (SELECT COUNT(*) FROM live_quiz_payouts p
              WHERE p.episode_id = x.episode_id
                AND p.amount_minor IS DISTINCT FROM (SELECT SUM(f.amount) FROM financial_transactions f WHERE f.reference = p.ledger_reference)) AS "payoutsOff"
       FROM live_quiz_escrow x
       JOIN live_quiz_episodes e ON e.id = x.episode_id
       JOIN live_quiz_shows s ON s.id = e.show_id
       LEFT JOIN live_quiz_settlements st ON st.episode_id = x.episode_id
      WHERE x.status = 'held' OR x.created_at > NOW() - make_interval(days => :days) OR x.settled_at > NOW() - make_interval(days => :days)`,
    { days: RECENT_DAYS }
  );
}

async function feesToCheck() {
  const settled = await select(
    `SELECT st.episode_id AS "episodeId", s.title, st.summary
       FROM live_quiz_settlements st
       JOIN live_quiz_episodes e ON e.id = st.episode_id
       JOIN live_quiz_shows s ON s.id = e.show_id
      WHERE st.status = 'paid' AND st.settled_at > NOW() - make_interval(days => :days)`,
    { days: RECENT_DAYS }
  );
  if (!settled.length) return [];
  const payments = await select(
    `SELECT episode_id AS "episodeId", currency, SUM(amount_minor) AS minor
       FROM live_quiz_payments
      WHERE episode_id IN (:ids) AND status = 'settled' AND NOT is_test
      GROUP BY episode_id, currency`,
    { ids: settled.map((r) => r.episodeId) }
  );
  const out = [];
  for (const row of settled) {
    const shared = rules.sharedFromSummary(typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary);
    const mine = payments.filter((p) => p.episodeId === row.episodeId);
    const currencies = new Set([...Object.keys(shared), ...mine.map((p) => p.currency)]);
    for (const currency of currencies) {
      out.push({
        episodeId: row.episodeId,
        title: row.title,
        currency,
        settledMinor: Number(mine.find((p) => p.currency === currency)?.minor ?? 0),
        sharedMinor: shared[currency] ?? 0,
      });
    }
  }
  return out;
}

async function cancelledUnrefunded() {
  return select(
    `SELECT p.episode_id AS "episodeId", s.title, COUNT(*) AS count
       FROM live_quiz_payments p
       JOIN live_quiz_episodes e ON e.id = p.episode_id
       JOIN live_quiz_shows s ON s.id = e.show_id
      WHERE p.status = 'paid' AND NOT p.is_test AND e.status = 'cancelled'
        AND e.cancelled_at < NOW() - make_interval(mins => :minutes)
      GROUP BY p.episode_id, s.title`,
    { minutes: rules.STALE_MINUTES }
  );
}

/** Runs the check once, saves it, and alerts staff if anything is off. Returns the saved run. */
async function runCheck({ now = new Date() } = {}) {
  store.assertReady();
  const [holds, fees, unrefunded] = await Promise.all([holdsToCheck(), feesToCheck(), cancelledUnrefunded()]);
  const problems = [];
  const add = (row, list) => list.forEach((problem) => problems.push({ episodeId: row.episodeId, title: row.title, problem }));
  holds.forEach((h) => add(h, rules.holdProblems(h, now)));
  fees.forEach((f) => add(f, rules.feeProblems(f)));
  unrefunded.forEach((c) => add(c, rules.unrefundedProblems(c)));

  const checked = new Set([...holds, ...fees, ...unrefunded].map((r) => r.episodeId)).size;
  const [saved] = await select(
    'INSERT INTO live_quiz_money_checks (checked, problems) VALUES (:checked, CAST(:problems AS JSONB)) RETURNING id, checked_at',
    { checked, problems: JSON.stringify(problems) }
  );
  if (problems.length) {
    console.error(`[LiveQuiz] Money check: ${problems.length} problem${problems.length === 1 ? '' : 's'} found`);
    require('../../../services/staffAlertService').notify('livequiz.money_check', {
      title: `The quiz money check found ${problems.length} ${problems.length === 1 ? 'problem' : 'problems'}`,
      lines: problems.slice(0, 10).map((p) => `${p.title}: ${p.problem}`),
    });
  }
  return { checkedAt: saved.checked_at, checked, problems };
}

/** The latest run, for staff (null if it has never run). */
async function latest() {
  const [row] = await select('SELECT checked_at, checked, problems FROM live_quiz_money_checks ORDER BY checked_at DESC, id DESC LIMIT 1');
  if (!row) return null;
  return { checkedAt: row.checked_at, checked: Number(row.checked), problems: typeof row.problems === 'string' ? JSON.parse(row.problems) : row.problems };
}

let running = false;
/** For the daily timer: never overlaps itself and never throws. */
async function daily() {
  if (running || !isReady()) return;
  running = true;
  try {
    await runCheck();
  } catch (error) {
    console.error('[LiveQuiz] Money check failed:', error.message);
  } finally {
    running = false;
  }
}

module.exports = { runCheck, latest, daily, RECENT_DAYS };
