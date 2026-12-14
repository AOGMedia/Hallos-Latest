const sequelize = require('../../../config/db');
const { LiveQuizError } = require('../errors');
const rules = require('../rules/quizClass');
const { checkImportRow } = require('../rules/importRow');
const { currentLimits } = require('../limits');
const { setting } = require('../settings');
const money = require('./money');
const store = require('./store');
const pool = require('./pool');
const registrations = require('./registrations');
const checkout = require('./checkout');
const taxonomy = require('./taxonomy');
const { costOf, holdAndOpen, cancel, withLockedEpisode, assertVersion } = require('./lifecycle');
const series = require('./series');
const seriesRules = require('../rules/series');

/**
 * The host's side of quiz classes: build, save, submit for review, pay the
 * rewards, cancel. The builder keeps the whole quiz on the device and saves it
 * in one go (PUT), so every rule about what can change, and when, lives in save().
 */

/** The episode, if it is this host's; otherwise 404 (never reveal other hosts' quizzes). */
function assertOwner(row, user) {
  if (row.host_id !== user.id) throw store.notFound();
}

async function full(row, transaction) {
  const children = await store.loadChildren(row, transaction);
  const cost = costOf(row, children);
  const [hold, balance, signups, seriesInfo] = await Promise.all([
    money.holdOf(row.id),
    money.balanceOf(row.host_id, row.currency),
    registrations.summaryOf(row.id),
    series.seriesOf(row, transaction),
  ]);
  const shared = ['open', 'live'].includes(row.status);
  return store.toApi(row, children, {
    series: seriesInfo,
    registrations: { confirmed: signups.confirmed },
    // Join links for each team, once contestants can register.
    teamLinks: shared && row.kind === 'competition'
      ? children.teams.map((t) => ({ teamId: t.id, name: t.name, url: `${checkout.quizUrl(row.id)}?team=${t.join_token}` }))
      : [],
    shareUrl: shared ? checkout.quizUrl(row.id) : null,
    rewardCost: { amount: cost.amountMinor / 100, currency: cost.currency },
    hold,
    walletBalance: { amount: balance, currency: row.currency },
    fundDeadline: row.status === 'awaiting_funds' && row.starts_at
      ? new Date(new Date(row.starts_at).getTime() - setting('fund_deadline_hours') * 3600_000)
      : null,
  });
}

async function get(user, id) {
  const row = await store.loadEpisode(id);
  assertOwner(row, user);
  return full(row);
}

async function listMine(user, { status } = {}) {
  store.assertReady();
  const filter = rules.STATUSES.includes(status) ? 'AND e.status = :status' : '';
  const rows = await store.select(
    `SELECT ${store.SUMMARY_COLUMNS}
       FROM live_quiz_episodes e JOIN live_quiz_shows s ON s.id = e.show_id
      WHERE s.host_id = :hostId ${filter}
      ORDER BY (e.archived_at IS NULL) DESC, (e.status IN ('draft', 'changes_requested', 'awaiting_funds')) DESC, e.starts_at ASC NULLS LAST, e.updated_at DESC
      LIMIT 200`,
    { hostId: user.id, status }
  );
  return { items: rows.map(store.toSummary) };
}

async function create(user, input) {
  store.assertReady();
  const draft = rules.cleanDraft(input, currentLimits());
  const id = await sequelize.transaction(async (transaction) => {
    const episodeId = await store.createShow(user.id, draft, transaction);
    const row = await store.loadEpisode(episodeId, { transaction, lock: true });
    await store.writeDraft(row, draft, transaction);
    await store.logActivity(episodeId, user.id, 'created', {}, transaction);
    return episodeId;
  });
  return get(user, id);
}

/**
 * Saves the whole quiz. `input.version` must match (someone else, or another
 * tab, may have changed it).
 *   draft, changes requested   anything goes
 *   in review                  withdraw first
 *   approved (paying / open)   time, length and contestant limit change freely;
 *                              any other change goes back to review and gives
 *                              the held rewards back until it is approved again
 */
async function save(user, id, input) {
  const limits = currentLimits();
  const draft = rules.cleanDraft(input, limits);
  const outcome = await withLockedEpisode(id, async (row, children, transaction) => {
    assertOwner(row, user);
    assertVersion(row, input?.version, { required: true });

    // A series shares its title, cover, teams and so on. Once any episode is
    // approved, those were reviewed and people registered for them: they stay.
    if (row.schedule === 'series' && seriesRules.sharedChanged(store.toDraft(row, children), draft)) {
      const others = await series.episodesOf(row.show_id, transaction);
      if (series.sharedLocked(others, row.id)) {
        throw new LiveQuizError(
          409,
          'The title, description, cover, type, currency, sponsor and teams are shared by every episode and are already approved, so they can’t change. You can still change this episode’s date, questions, rewards and price.'
        );
      }
    }

    if (rules.FREE_EDIT.includes(row.status)) {
      await store.writeDraft(row, draft, transaction);
      return { event: null };
    }
    if (row.status === 'in_review') {
      throw new LiveQuizError(409, 'This quiz is being reviewed. Withdraw it from review to make changes.');
    }
    if (!rules.APPROVED.includes(row.status)) {
      throw new LiveQuizError(409, 'This quiz can’t be changed any more.');
    }

    const before = store.toDraft(row, children);
    const { confirmed } = await registrations.summaryOf(row.id);
    if (confirmed > 0 && rules.needsReview(before, draft)) {
      throw new LiveQuizError(
        409,
        `${confirmed} ${confirmed === 1 ? 'person has' : 'people have'} registered, so only the start time, length and contestant limit can change now.`
      );
    }
    if (draft.maxContestants < confirmed) {
      throw new LiveQuizError(400, `${confirmed} people have registered, so the limit can’t be lower than ${confirmed}.`, { field: 'maxContestants' });
    }
    if (rules.needsReview(before, draft)) {
      // Back to review, with the whole quiz checked again (no notice period: it was already accepted).
      rules.assertSubmittable(draft, { ...limits, noticeHours: 0 }, new Date());
      const released = await money.release(row.id, { reason: 'changed_after_approval', title: row.title }, transaction);
      await store.writeDraft(row, draft, transaction);
      await store.setStatus(row.id, 'in_review', { submittedAt: new Date(), reviewReason: null, reviewNotes: [] }, transaction);
      await store.logActivity(row.id, user.id, 'changed_after_approval', { released: released / 100 }, transaction);
      return { event: 'back_to_review' };
    }

    // Only the time, length or contestant limit changed.
    if (!draft.startsAt || draft.startsAt.getTime() < Date.now() + 3600_000) {
      throw new LiveQuizError(400, 'Choose a start time at least 1 hour from now.', { field: 'startsAt' });
    }
    await store.writeDraft(row, draft, transaction);
    if (before.startsAt?.getTime() !== draft.startsAt.getTime()) {
      await store.logActivity(row.id, user.id, 'rescheduled', { from: before.startsAt, to: draft.startsAt }, transaction);
      if (confirmed > 0) {
        // Reminders follow the new time.
        await store.run(
          "UPDATE live_quiz_registrations SET reminded_day_at = NULL, reminded_soon_at = NULL WHERE episode_id = :id AND status = 'confirmed'",
          { id: row.id },
          transaction
        );
        const people = await store.select("SELECT user_id FROM live_quiz_registrations WHERE episode_id = :id AND status = 'confirmed'", { id: row.id }, transaction);
        transaction.afterCommit(() => {
          const notify = require('../notify');
          for (const p of people) notify.tellContestant(p.user_id, row.id, 'rescheduled', { title: row.title, startsAt: draft.startsAt });
        });
      }
    }
    return { event: null };
  });
  const result = await get(user, id);
  return outcome.event ? { ...result, notice: 'Your changes went back to review. The held rewards are back in your wallet until it is approved.' } : result;
}

async function remove(user, id) {
  return withLockedEpisode(id, async (row, children, transaction) => {
    assertOwner(row, user);
    if (row.status !== 'draft') throw new LiveQuizError(409, 'Only drafts can be deleted. Cancel this quiz instead.');
    // In a series only this episode goes; the show goes with its last episode.
    const [{ others }] = await store.select(
      'SELECT COUNT(*)::int AS others FROM live_quiz_episodes WHERE show_id = :showId AND id <> :id',
      { showId: row.show_id, id: row.id },
      transaction
    );
    if (others > 0) await store.run('DELETE FROM live_quiz_episodes WHERE id = :id', { id: row.id }, transaction);
    else await store.run('DELETE FROM live_quiz_shows WHERE id = :showId', { showId: row.show_id }, transaction);
    return { id };
  });
}

async function submit(user, id, { version } = {}) {
  const limits = currentLimits();
  await withLockedEpisode(id, async (row, children, transaction) => {
    assertOwner(row, user);
    assertVersion(row, version);
    if (!rules.FREE_EDIT.includes(row.status)) throw new LiveQuizError(409, 'This quiz has already been sent for review.');
    rules.assertSubmittable(store.toDraft(row, children), limits, new Date());
    await store.setStatus(row.id, 'in_review', { submittedAt: new Date(), reviewReason: null, reviewNotes: [] }, transaction);
    await store.logActivity(row.id, user.id, 'submitted', { questions: children.questions.length }, transaction);
  });
  return get(user, id);
}

async function withdraw(user, id) {
  await withLockedEpisode(id, async (row, children, transaction) => {
    assertOwner(row, user);
    if (row.status !== 'in_review') throw new LiveQuizError(409, 'This quiz isn’t waiting for review.');
    await store.setStatus(row.id, 'draft', {}, transaction);
    await store.logActivity(row.id, user.id, 'withdrawn', {}, transaction);
  });
  return get(user, id);
}

/** Pays the rewards of an approved quiz from the wallet, which opens it. 402 if the wallet is short. */
async function fund(user, id) {
  const result = await withLockedEpisode(id, async (row, children, transaction) => {
    assertOwner(row, user);
    if (row.status !== 'awaiting_funds') throw new LiveQuizError(409, row.status === 'open' ? 'The rewards are already paid.' : 'This quiz isn’t waiting for rewards.');
    const outcome = await holdAndOpen(row, children, transaction);
    if (outcome.status !== 'open') return outcome;
    await store.setStatus(row.id, 'open', {}, transaction);
    await store.logActivity(row.id, user.id, 'funded', { amount: outcome.cost.amountMinor / 100, currency: outcome.cost.currency }, transaction);
    return outcome;
  });
  if (result.status !== 'open') {
    throw new LiveQuizError(402, 'Your wallet doesn’t have enough for the rewards yet. Top up and try again.', {
      details: {
        currency: result.cost.currency,
        amount: result.cost.amountMinor / 100,
        balance: (result.balanceMinor ?? 0) / 100,
        shortfall: result.shortfallMinor / 100,
      },
    });
  }
  return get(user, id);
}

async function cancelByHost(user, id, { reason } = {}) {
  const clean = rules.cleanReason(reason, { required: false });
  await withLockedEpisode(id, async (row, children, transaction) => {
    assertOwner(row, user);
    await cancel(row, { actorId: user.id, reason: clean, by: 'host' }, transaction);
  });
  return get(user, id);
}

// ---------- Question sources for the builder ----------

const MAX_PICK = 100;

/** Pool questions for browsing: no answers (they come with a pick). Active only. */
async function browsePool(query = {}) {
  const page = await pool.list({ ...query, status: 'active' });
  return { ...page, items: page.items.map(({ correctIndex, active, usageCount, createdAt, updatedAt, ...rest }) => rest) };
}

async function poolTaxonomy() {
  const tree = await taxonomy.tree();
  const prune = (nodes, childKey) =>
    nodes.filter((n) => n.activeCount > 0).map(({ questionCount, activeCount, ...rest }) => ({
      ...rest,
      questionCount: activeCount,
      ...(childKey ? { [childKey]: prune(rest[childKey], childKey === 'subjects' ? 'topics' : null) } : {}),
    }));
  return prune(tree, 'subjects');
}

/** Full copies of the picked pool questions, ready to put in a quiz. */
async function pickFromPool(ids) {
  store.assertReady();
  if (!Array.isArray(ids) || ids.length === 0) throw new LiveQuizError(400, 'Choose at least one question.', { field: 'ids' });
  if (ids.length > MAX_PICK) throw new LiveQuizError(400, `Choose at most ${MAX_PICK} questions at a time.`, { field: 'ids' });
  const valid = [...new Set(ids.filter(taxonomy.isUuid))];
  if (!valid.length) return { questions: [] };
  const rows = await store.select('SELECT * FROM live_quiz_pool_questions WHERE id IN (:ids) AND active', { ids: valid });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const seconds = setting('question_seconds_default');
  return {
    questions: valid.filter((id) => byId.has(id)).map((id) => {
      const r = byId.get(id);
      return {
        source: 'pool',
        poolQuestionId: r.id,
        text: r.text,
        options: r.options,
        correctIndex: r.correct_index,
        difficulty: r.difficulty,
        categoryId: r.category_id,
        subjectId: r.subject_id,
        topicId: r.topic_id,
        seconds,
      };
    }),
  };
}

/**
 * Checks a spreadsheet of the host's own questions (same columns as the pool
 * import; category optional, matched to existing names only). Changes nothing:
 * the builder adds the questions to the quiz. Returns { questions, errors }.
 */
async function checkImport(rows) {
  store.assertReady();
  const max = setting('questions_max');
  if (!Array.isArray(rows) || rows.length === 0) throw new LiveQuizError(400, 'The file has no questions.', { field: 'rows' });
  if (rows.length > max) throw new LiveQuizError(400, `A quiz can have at most ${max} questions. Split the file.`, { field: 'rows' });
  const seconds = setting('question_seconds_default');
  const cache = new Map();
  const errors = [];
  const questions = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const line = Number.isInteger(row?.line) && row.line > 0 ? row.line : i + 2;
    const checked = checkImportRow(row);
    const problems = checked.problems.filter((p) => !(p.field === 'category' && !checked.path.category));
    if (problems.length) {
      problems.forEach((p) => errors.push({ line, field: p.field, message: p.message }));
      continue;
    }
    const ids = checked.path.category
      ? await taxonomy.resolvePathByNames(checked.path, { create: false, cache })
      : { categoryId: null, subjectId: null, topicId: null };
    const real = (value) => (typeof value === 'string' && !value.startsWith('new:') ? value : null);
    const categoryId = real(ids.categoryId);
    const subjectId = categoryId ? real(ids.subjectId) : null;
    questions.push({
      source: 'host',
      poolQuestionId: null,
      text: checked.question.text,
      options: checked.question.options,
      correctIndex: checked.question.correctIndex,
      difficulty: checked.question.difficulty,
      categoryId,
      subjectId,
      topicId: subjectId ? real(ids.topicId) : null,
      seconds,
    });
  }
  return { questions: errors.length ? [] : questions, errors };
}

/** The host's list of who registered (names and teams only). */
async function contestantsOf(user, id) {
  const row = await store.loadEpisode(id);
  assertOwner(row, user);
  return { items: await registrations.contestants(row.id) };
}

const FINISHED = ['ended', 'cancelled', 'rejected'];

/** Tidies a finished quiz away from the host's list, or brings it back. Nothing is deleted. */
async function archive(user, id, on) {
  return withLockedEpisode(id, async (row, children, transaction) => {
    assertOwner(row, user);
    if (!FINISHED.includes(row.status)) throw new LiveQuizError(409, 'Only finished quizzes can be archived.');
    await store.run(`UPDATE live_quiz_episodes SET archived_at = ${on ? 'NOW()' : 'NULL'} WHERE id = :id`, { id: row.id }, transaction);
    await store.logActivity(row.id, user.id, on ? 'archived' : 'unarchived', {}, transaction);
  }).then(() => get(user, id));
}

/**
 * "Run it again": a new draft quiz copied from this one (look, questions, teams,
 * rewards), with no date. The original, its results and its money stay as they were.
 */
async function runAgain(user, id) {
  const source = await get(user, id);
  const { startsAt: _startsAt, ...rest } = source;
  return create(user, {
    title: rest.title,
    description: rest.description,
    coverUrl: rest.coverUrl,
    poster: rest.poster,
    kind: rest.kind,
    currency: rest.currency,
    sponsor: rest.sponsor,
    durationMinutes: rest.durationMinutes,
    maxContestants: rest.maxContestants,
    pricePoints: rest.pricePoints,
    points: rest.points,
    answerSeconds: rest.answerSeconds,
    turnMode: rest.turnMode,
    teams: (rest.teams || []).map(({ id: _id, ...team }) => team),
    questions: (rest.questions || []).map(({ id: _id, ...question }) => question),
    rewards: rest.rewards,
    startsAt: null,
  });
}

module.exports = {
  archive, runAgain,
  get, listMine, create, save, remove, submit, withdraw, fund, cancelByHost, contestantsOf,
  browsePool, poolTaxonomy, pickFromPool, checkImport,
};
