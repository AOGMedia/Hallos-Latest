const { LiveQuizError } = require('../errors');
const rules = require('../rules/quizClass');
const { setting } = require('../settings');
const notify = require('../notify');
const money = require('./money');
const store = require('./store');
const { costOf, holdAndOpen, cancel, withLockedEpisode, assertVersion } = require('./lifecycle');

/**
 * Staff review of quiz classes: the queue, one quiz in full (answers included),
 * and the decisions. Approving holds the rewards from the host's wallet; if the
 * wallet is short, the quiz waits for the host to pay (awaiting_funds).
 * Emails go out after the decision is saved.
 */
const clampInt = (value, fallback, min, max) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};
const likePattern = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** One page of quiz classes. status: a status, or 'all'. Default: waiting for review, oldest first. */
async function list(query = {}) {
  store.assertReady();
  const status = query.status === 'all' || rules.STATUSES.includes(query.status) ? query.status : 'in_review';
  const page = clampInt(query.page, 1, 1, 100000);
  const limit = clampInt(query.limit, 20, 1, 100);
  const where = [];
  const replacements = { limit, offset: (page - 1) * limit };
  if (status !== 'all') {
    where.push('e.status = :status');
    replacements.status = status;
  } else {
    where.push("e.status <> 'draft'");
  }
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : '';
  if (q) {
    where.push(`(s.title ILIKE :q OR u.email ILIKE :q OR (u.firstname || ' ' || u.lastname) ILIKE :q)`);
    replacements.q = likePattern(q);
  }
  const clause = `WHERE ${where.join(' AND ')}`;
  const order = status === 'in_review' ? 'e.submitted_at ASC NULLS LAST, e.id' : 'e.updated_at DESC, e.id';
  const from = `FROM live_quiz_episodes e JOIN live_quiz_shows s ON s.id = e.show_id LEFT JOIN "Users" u ON u.id = s.host_id`;

  const [rows, [{ total }], counts] = await Promise.all([
    store.select(
      `SELECT ${store.SUMMARY_COLUMNS}, u.firstname, u.lastname, u.email ${from} ${clause} ORDER BY ${order} LIMIT :limit OFFSET :offset`,
      replacements
    ),
    store.select(`SELECT COUNT(*)::int AS total ${from} ${clause}`, replacements),
    store.select("SELECT status, COUNT(*)::int AS count FROM live_quiz_episodes WHERE status <> 'draft' GROUP BY status"),
  ]);
  return {
    items: rows.map((row) => ({
      ...store.toSummary(row),
      host: { id: row.host_id, name: [row.firstname, row.lastname].filter(Boolean).join(' ') || 'Unknown', email: row.email ?? null },
    })),
    counts: Object.fromEntries(counts.map((c) => [c.status, c.count])),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

async function hostProfile(hostId) {
  const [[user], [history]] = await Promise.all([
    store.select('SELECT id, firstname, lastname, email, "createdAt" AS joined_at FROM "Users" WHERE id = :hostId', { hostId }),
    store.select(
      `SELECT COUNT(*) FILTER (WHERE e.status <> 'draft')::int AS submitted,
              COUNT(*) FILTER (WHERE e.status IN ('awaiting_funds', 'open', 'live', 'ended'))::int AS approved,
              COUNT(*) FILTER (WHERE e.status = 'rejected')::int AS rejected,
              COUNT(*) FILTER (WHERE e.status = 'cancelled')::int AS cancelled,
              COUNT(*) FILTER (WHERE e.status = 'ended')::int AS ended
         FROM live_quiz_episodes e JOIN live_quiz_shows s ON s.id = e.show_id WHERE s.host_id = :hostId`,
      { hostId }
    ),
  ]);
  return {
    id: hostId,
    name: user ? [user.firstname, user.lastname].filter(Boolean).join(' ') : 'Unknown',
    email: user?.email ?? null,
    joinedAt: user?.joined_at ?? null,
    quizClasses: history,
  };
}

/** One quiz class in full for staff: answers, cost, hold, host and history. */
async function detail(id) {
  const row = await store.loadEpisode(id);
  const children = await store.loadChildren(row);
  const cost = costOf(row, children);
  const registrations = require('./registrations');
  const [hold, balance, host, activity, signups, contestants, refunds, payout, series] = await Promise.all([
    money.holdOf(row.id),
    money.balanceOf(row.host_id, row.currency),
    hostProfile(row.host_id),
    store.activityOf(row.id),
    registrations.summaryOf(row.id),
    registrations.contestants(row.id),
    require('./refunds').listForEpisode(row.id),
    require('./payouts').forStaff(row.id),
    require('./series').seriesOf(row),
  ]);
  return store.toApi(row, children, {
    // A series: which episode, and whether the shared details were approved with an earlier one.
    series: series.isSeries ? { number: series.number, episodes: series.episodes.length, sharedApproved: series.sharedLocked } : null,
    rewardCost: { amount: cost.amountMinor / 100, currency: cost.currency },
    hold,
    payout,
    walletBalance: { amount: balance, currency: row.currency },
    host,
    activity,
    registrations: { confirmed: signups.confirmed, payments: signups.payments, contestants, refunds },
  });
}

const requireStatus = (row, status, message) => {
  if (row.status !== status) throw new LiveQuizError(409, message ?? 'This quiz isn’t waiting for review any more. Reload to see where it is.');
};

async function approve(staff, id, { version } = {}) {
  const result = await withLockedEpisode(id, async (row, children, transaction) => {
    requireStatus(row, 'in_review');
    assertVersion(row, version);
    const outcome = await holdAndOpen(row, children, transaction);
    await store.setStatus(row.id, outcome.status, { reviewedAt: new Date(), reviewedBy: staff.id, reviewReason: null, reviewNotes: [] }, transaction);
    await store.logActivity(row.id, staff.id, 'approved', {
      status: outcome.status,
      amount: outcome.cost.amountMinor / 100,
      currency: outcome.cost.currency,
    }, transaction);
    // How often each pool question gets used, for the pool screen.
    const poolIds = children.questions.map((q) => q.pool_question_id).filter(Boolean);
    if (poolIds.length) {
      await store.run('UPDATE live_quiz_pool_questions SET usage_count = usage_count + 1 WHERE id IN (:poolIds)', { poolIds }, transaction);
    }
    return { row, outcome };
  });
  const { row, outcome } = result;
  if (outcome.status === 'open') {
    notify.tellHost(row.host_id, row.id, 'approved', { title: row.title, startsAt: row.starts_at });
  } else {
    const deadline = row.starts_at ? new Date(new Date(row.starts_at).getTime() - setting('fund_deadline_hours') * 3600_000) : null;
    notify.tellHost(row.host_id, row.id, 'awaiting_funds', {
      title: row.title, amount: outcome.cost.amountMinor / 100, currency: outcome.cost.currency, deadline,
    });
  }
  return detail(id);
}

/**
 * Sends the quiz back to the host. `notes` are per question:
 * [{ questionId, note }], kept with the question's number and text so they
 * still make sense after the host edits.
 */
async function requestChanges(staff, id, { reason, notes, version } = {}) {
  const cleanReason = rules.cleanReason(reason);
  const row = await withLockedEpisode(id, async (current, children, transaction) => {
    requireStatus(current, 'in_review');
    assertVersion(current, version);
    const byId = new Map(children.questions.map((q) => [q.id, q]));
    const cleanNotes = (Array.isArray(notes) ? notes : [])
      .filter((n) => n && byId.has(n.questionId))
      .map((n) => {
        const question = byId.get(n.questionId);
        return {
          position: question.position,
          text: question.text,
          note: rules.cleanReason(n.note, { field: `notes.${n.questionId}` }),
        };
      })
      .sort((a, b) => a.position - b.position);
    await store.setStatus(current.id, 'changes_requested', {
      reviewedAt: new Date(), reviewedBy: staff.id, reviewReason: cleanReason, reviewNotes: cleanNotes,
    }, transaction);
    await store.logActivity(current.id, staff.id, 'changes_requested', { reason: cleanReason, notes: cleanNotes.length }, transaction);
    return { ...current, notes: cleanNotes };
  });
  notify.tellHost(row.host_id, row.id, 'changes_requested', { title: row.title, reason: cleanReason, notes: row.notes });
  return detail(id);
}

async function reject(staff, id, { reason, version } = {}) {
  const cleanReason = rules.cleanReason(reason);
  const row = await withLockedEpisode(id, async (current, children, transaction) => {
    requireStatus(current, 'in_review');
    assertVersion(current, version);
    await store.setStatus(current.id, 'rejected', { reviewedAt: new Date(), reviewedBy: staff.id, reviewReason: cleanReason, reviewNotes: [] }, transaction);
    await store.logActivity(current.id, staff.id, 'rejected', { reason: cleanReason }, transaction);
    return current;
  });
  notify.tellHost(row.host_id, row.id, 'rejected', { title: row.title, reason: cleanReason });
  return detail(id);
}

/** Calls off a quiz that's in review or approved; held rewards go back to the host. */
async function cancelByStaff(staff, id, { reason } = {}) {
  const cleanReason = rules.cleanReason(reason);
  const { row, refunded } = await withLockedEpisode(id, async (current, children, transaction) => ({
    row: current,
    refunded: await cancel(current, { actorId: staff.id, reason: cleanReason, by: 'staff' }, transaction),
  }));
  notify.tellHost(row.host_id, row.id, 'cancelled', { title: row.title, reason: cleanReason, refunded, currency: row.currency });
  return detail(id);
}

module.exports = { list, detail, approve, requestChanges, reject, cancelByStaff };
