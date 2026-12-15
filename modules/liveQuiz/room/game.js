const sequelize = require('../../../config/db');
const { LiveQuizError } = require('../errors');
const rules = require('../rules/game');
const store = require('../services/store');
const data = require('./data');
const events = require('./events');
const timers = require('./timers');
const { actorIn, assertRunsGame, assertSeat } = require('./people');
const { publicRound, iso } = require('./payloads');

/**
 * The round engine. Host actions (push, pick, skip, pause, resume) and the
 * picked contestant's answer each run in one short transaction with the
 * episode row locked, then the round row, so two answers can never both win
 * and a double tap changes nothing. Raising a hand doesn't lock the episode
 * (hundreds can go up at once); it only touches the hand's own row.
 *
 * After each commit the room is told through events.js.
 */

const conflict = (message) => new LiveQuizError(409, message);
const state = () => require('./state');

function afterCommit(transaction, fn) {
  transaction.afterCommit(() => {
    try {
      fn();
    } catch (error) {
      console.error('[LiveQuiz] After an action:', error.message);
    }
  });
}

const tellHands = (episodeId, roundId) =>
  events.emitSoon(episodeId, 'hands', async () => {
    const { queue, total } = await data.handsOf(roundId, { limit: 20 });
    return { roundId, queue, total };
  });

async function tellLeaderboard(episodeId) {
  const board = await state().board(episodeId);
  events.emit(episodeId, 'leaderboard', board);
}

/** The round's timer: resolves its main countdown or its answer timer. */
function arm(round) {
  const at = round.status === 'answering' ? new Date(new Date(round.answer_deadline_at).getTime() + rules.ANSWER_GRACE_MS) : round.deadline_at;
  timers.schedule(round.id, at, (id) => resolveRound(id).catch((e) => console.error('[LiveQuiz] Round timer:', e.message)));
}

// ---------------------------------------------------------------- host actions

async function push(user, episodeId, { questionId } = {}) {
  store.assertReady();
  const opened = await sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    assertRunsGame(role);
    const active = await data.activeRound(row.id, { transaction, lock: true });
    const question = await data.nextQuestion(row.id, typeof questionId === 'string' && questionId ? questionId : null, transaction);
    const playersJoined = await data.playersJoined(row.id, transaction);
    const block = rules.pushBlock({ status: row.status, paused: Boolean(row.paused_at), activeRound: active, nextQuestion: question, playersJoined });
    if (block) throw conflict(block);

    const { pushed } = await data.progress(row.id, transaction);
    const number = pushed + 1;
    const teams = row.turn_mode ? await data.teamsOf(row.show_id, transaction) : [];
    const now = new Date();
    const [round] = await store.select(
      `INSERT INTO live_quiz_rounds (episode_id, question_id, number, status, points, seconds, turn_team_id, opened_at, deadline_at)
       VALUES (:episodeId, :questionId, :number, 'open', :points, :seconds, :turnTeamId, :now, :deadline)
       RETURNING *`,
      {
        episodeId: row.id,
        questionId: question.id,
        number,
        points: rules.pointsFor(question.difficulty, row),
        seconds: question.seconds,
        turnTeamId: rules.turnTeamFor(number, teams, row.turn_mode),
        now,
        deadline: new Date(now.getTime() + question.seconds * 1000),
      },
      transaction
    );
    afterCommit(transaction, () => {
      events.emit(row.id, 'round_opened', { round: publicRound(round, question) });
      arm(round);
    });
    return round;
  });
  return { round: opened.id };
}

async function pick(user, episodeId, { userId } = {}) {
  store.assertReady();
  const target = Number(userId);
  if (!Number.isInteger(target)) throw new LiveQuizError(400, 'Choose a raised hand.', { field: 'userId' });
  return sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    assertRunsGame(role);
    const round = await data.activeRound(row.id, { transaction, lock: true });
    // A double tap on the same name: already picked, nothing changes.
    if (round?.status === 'answering' && Number(round.answerer_id) === target) return { round: round.id, answererId: target };
    const hand = round ? await data.handOf(round.id, target, { transaction, lock: true }) : null;
    const block = rules.pickBlock({ status: row.status, paused: Boolean(row.paused_at), round, hand, turnTeamId: round?.turn_team_id });
    if (block) throw conflict(block);

    const now = new Date();
    const answerDeadline = new Date(now.getTime() + row.answer_seconds * 1000);
    const [updated] = await store.select(
      `UPDATE live_quiz_rounds
          SET status = 'answering', answerer_id = :target, picked_at = :now, answer_deadline_at = :answerDeadline,
              remaining_ms = :remaining, deadline_at = NULL
        WHERE id = :id RETURNING *`,
      { id: round.id, target, now, answerDeadline, remaining: rules.remainingMs(round.deadline_at, now) },
      transaction
    );
    await store.run("UPDATE live_quiz_hands SET state = 'picked' WHERE round_id = :roundId AND user_id = :target", { roundId: round.id, target }, transaction);
    const who = await data.person(target, transaction);
    afterCommit(transaction, () => {
      events.emit(row.id, 'answering', {
        roundId: round.id,
        answerer: { userId: target, name: who.name, teamId: hand.team_id ?? null },
        answerDeadlineAt: iso(answerDeadline),
        remainingMs: updated.remaining_ms,
      });
      tellHands(row.id, round.id);
      arm(updated);
    });
    return { round: round.id, answererId: target };
  });
}

/** Closes the active round with no score: skipped by the host, or because the quiz ended. */
async function closeActive(row, transaction, status = 'skipped') {
  const round = await data.activeRound(row.id, { transaction, lock: true });
  if (!round) return null;
  const [closed] = await store.select(
    `UPDATE live_quiz_rounds SET status = :status, closed_at = NOW(), answer_deadline_at = NULL, deadline_at = NULL
      WHERE id = :id RETURNING *`,
    { id: round.id, status },
    transaction
  );
  const question = await data.questionById(round.question_id, transaction);
  return { round: closed, question };
}

async function skip(user, episodeId) {
  store.assertReady();
  return sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    assertRunsGame(role);
    if (row.status !== 'live') throw conflict('The quiz isn’t live.');
    const closed = await closeActive(row, transaction);
    if (!closed) throw conflict('There’s no question to skip.');
    afterCommit(transaction, () => {
      timers.cancel(closed.round.id);
      events.emit(row.id, 'round_skipped', { roundId: closed.round.id, correctIndex: closed.question.correct_index });
    });
    return { round: closed.round.id, status: 'skipped' };
  });
}

/** Turn mode: lets every team's hands be picked for this question. */
async function openToAll(user, episodeId) {
  store.assertReady();
  return sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    assertRunsGame(role);
    const round = await data.activeRound(row.id, { transaction, lock: true });
    if (!round) throw conflict('There’s no open question.');
    if (!round.open_to_all) {
      await store.run('UPDATE live_quiz_rounds SET open_to_all = true WHERE id = :id', { id: round.id }, transaction);
      afterCommit(transaction, () => events.emit(row.id, 'open_to_all', { roundId: round.id }));
    }
    return { round: round.id, openToAll: true };
  });
}

/** Freezes every countdown. `reason`: 'host' (pressed Pause) or 'host_away' (the host dropped). */
async function pauseLocked(row, reason, transaction) {
  if (row.paused_at) return false;
  await data.setLive(row.id, { pausedAt: new Date(), pauseReason: reason }, transaction);
  const round = await data.activeRound(row.id, { transaction });
  afterCommit(transaction, () => {
    if (round) timers.cancel(round.id);
    events.emit(row.id, 'paused', { reason });
  });
  return true;
}

/** Starts the countdowns again, moved on by however long the pause lasted. */
async function resumeLocked(row, transaction) {
  if (!row.paused_at) return false;
  const shiftMs = Math.max(0, Date.now() - new Date(row.paused_at).getTime());
  await data.setLive(row.id, { pausedAt: null, pauseReason: null }, transaction);
  const [round] = await store.select(
    `UPDATE live_quiz_rounds
        SET deadline_at = deadline_at + make_interval(secs => :shift),
            answer_deadline_at = answer_deadline_at + make_interval(secs => :shift)
      WHERE episode_id = :episodeId AND status IN ('open', 'answering') RETURNING *`,
    { episodeId: row.id, shift: shiftMs / 1000 },
    transaction
  );
  afterCommit(transaction, () => {
    events.emit(row.id, 'resumed', { deadlineAt: iso(round?.deadline_at), answerDeadlineAt: iso(round?.answer_deadline_at) });
    if (round) arm(round);
  });
  return true;
}

async function pause(user, episodeId) {
  store.assertReady();
  return sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    assertRunsGame(role);
    if (row.status !== 'live') throw conflict('The quiz isn’t live.');
    await pauseLocked(row, 'host', transaction);
    return { paused: true };
  });
}

async function resume(user, episodeId) {
  store.assertReady();
  return sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    assertRunsGame(role);
    if (row.status !== 'live') throw conflict('The quiz isn’t live.');
    await resumeLocked(row, transaction);
    return { paused: false };
  });
}

// ---------------------------------------------------------------- contestants

/** Raise (`up: true`) or lower a hand. Repeating it changes nothing. */
async function hand(user, episodeId, { up = true } = {}, seat = null) {
  store.assertReady();
  const { row, member, registration, role } = await actorIn(episodeId, user);
  assertSeat(member, seat);
  const round = await data.activeRound(row.id);
  const attempted = round ? Boolean(await data.attemptOf(round.id, user.id)) : false;
  const block = rules.handBlock({ role, round, paused: Boolean(row.paused_at), attempted });
  if (block) throw conflict(block);

  const result = up
    ? await store.select(
        `INSERT INTO live_quiz_hands (round_id, episode_id, user_id, team_id, state) VALUES (:roundId, :episodeId, :userId, :teamId, 'up')
         ON CONFLICT (round_id, user_id) DO UPDATE SET state = 'up', raised_at = clock_timestamp() WHERE live_quiz_hands.state = 'down'
         RETURNING state`,
        { roundId: round.id, episodeId: row.id, userId: user.id, teamId: registration?.team_id ?? null }
      )
    : await store.select(
        "UPDATE live_quiz_hands SET state = 'down' WHERE round_id = :roundId AND user_id = :userId AND state = 'up' RETURNING state",
        { roundId: round.id, userId: user.id }
      );
  if (result.length) tellHands(row.id, round.id);
  const mine = await data.handOf(round.id, user.id);
  return { round: round.id, hand: mine?.state ?? 'down' };
}

/** Scores one answer (or a timeout, `option` null) for the picked contestant. Runs inside the caller's transaction. */
async function settleAnswer(row, round, userId, option, transaction) {
  const question = await data.questionById(round.question_id, transaction);
  const registration = await data.registrationOf(row.id, userId, transaction);
  const now = new Date();
  const correct = option != null && option === question.correct_index;
  const points = correct ? round.points : 0;
  const answerMs = Math.max(0, now.getTime() - new Date(round.picked_at).getTime());
  const timedOut = option == null;

  await store.run(
    `INSERT INTO live_quiz_attempts (round_id, episode_id, user_id, option_index, correct, points, answer_ms)
     VALUES (:roundId, :episodeId, :userId, :option, :correct, :points, :answerMs)`,
    { roundId: round.id, episodeId: row.id, userId, option, correct, points, answerMs: timedOut ? row.answer_seconds * 1000 : answerMs },
    transaction
  );
  // A timeout is "no answer": it uses up their turn but isn't counted as answered.
  if (!timedOut) {
    await data.addScore({ episodeId: row.id, userId, teamId: registration?.team_id, correct, points, answerMs }, transaction);
  }
  await store.run("UPDATE live_quiz_hands SET state = 'done' WHERE round_id = :roundId AND user_id = :userId", { roundId: round.id, userId }, transaction);

  let updated;
  if (correct) {
    [updated] = await store.select(
      `UPDATE live_quiz_rounds SET status = 'won', winner_id = :userId, closed_at = :now, answer_deadline_at = NULL
        WHERE id = :id RETURNING *`,
      { id: round.id, userId, now },
      transaction
    );
  } else {
    // Back to the main countdown, with the time that was left when they were picked.
    [updated] = await store.select(
      `UPDATE live_quiz_rounds
          SET status = 'open', answerer_id = NULL, picked_at = NULL, answer_deadline_at = NULL,
              deadline_at = :deadline, remaining_ms = NULL
        WHERE id = :id RETURNING *`,
      { id: round.id, deadline: new Date(now.getTime() + Number(round.remaining_ms ?? 0)) },
      transaction
    );
  }
  const who = await data.person(userId, transaction);
  afterCommit(transaction, () => {
    const person = { userId, name: who.name, teamId: registration?.team_id ?? null };
    if (correct) {
      timers.cancel(round.id);
      events.emit(row.id, 'round_won', { roundId: round.id, winner: person, points, correctIndex: question.correct_index });
      tellLeaderboard(row.id).catch((e) => console.error('[LiveQuiz] Leaderboard event:', e.message));
    } else {
      events.emit(row.id, 'answer_wrong', { roundId: round.id, ...person, timedOut, deadlineAt: iso(updated.deadline_at) });
      tellHands(row.id, round.id);
      arm(updated);
    }
  });
  return { correct, points, timedOut, question };
}

async function answer(user, episodeId, body, seat = null) {
  store.assertReady();
  const input = rules.cleanAnswer(body);
  if (input.error) throw new LiveQuizError(400, input.error, { field: 'option' });
  return sequelize.transaction(async (transaction) => {
    const { row, member, role } = await actorIn(episodeId, user, { transaction, lock: true });
    assertSeat(member, seat);
    const round = await data.roundById(input.roundId, { transaction, lock: true });
    if (!round || round.episode_id !== row.id) throw conflict('This question has closed.');
    // A retry of an answer already taken: the same result again.
    const earlier = await data.attemptOf(round.id, user.id, transaction);
    if (earlier && earlier.option_index == null) throw conflict('Time ran out for your answer.');
    if (earlier) {
      return { correct: earlier.correct, points: earlier.points, ...(earlier.correct ? { correctIndex: earlier.option_index } : {}) };
    }
    const block = rules.answerBlock({ role, round, userId: user.id, paused: Boolean(row.paused_at), now: new Date() });
    if (block) throw conflict(block);
    const result = await settleAnswer(row, round, user.id, input.option, transaction);
    // A wrong answer doesn't reveal the right one: the question is still open for others.
    return { correct: result.correct, points: result.points, ...(result.correct ? { correctIndex: result.question.correct_index } : {}) };
  });
}

// ---------------------------------------------------------------- deadlines

/** Resolves one round whose countdown or answer timer has run out (no-op otherwise). */
async function resolveRound(roundId) {
  return sequelize.transaction(async (transaction) => {
    const [peek] = await store.select('SELECT episode_id FROM live_quiz_rounds WHERE id = :roundId', { roundId }, transaction);
    if (!peek) return null;
    const row = await store.loadEpisode(peek.episode_id, { transaction, lock: true });
    if (row.status !== 'live' || row.paused_at) return null;
    const round = await data.roundById(roundId, { transaction, lock: true });
    const now = Date.now();
    if (round.status === 'answering' && new Date(round.answer_deadline_at).getTime() + rules.ANSWER_GRACE_MS <= now) {
      await settleAnswer(row, round, round.answerer_id, null, transaction);
      return 'answer_timed_out';
    }
    if (round.status === 'open' && round.deadline_at && new Date(round.deadline_at).getTime() <= now) {
      await store.run("UPDATE live_quiz_rounds SET status = 'timed_out', closed_at = NOW() WHERE id = :id", { id: round.id }, transaction);
      const question = await data.questionById(round.question_id, transaction);
      afterCommit(transaction, () => events.emit(row.id, 'round_timed_out', { roundId: round.id, correctIndex: question.correct_index }));
      return 'timed_out';
    }
    if (rules.isActive(round)) afterCommit(transaction, () => arm(round)); // not due yet (e.g. resumed): keep a timer
    return null;
  });
}

/** Every round past its deadline in a live, unpaused quiz. Used by the room sweep. */
async function resolveDue() {
  const due = await store.select(
    `SELECT r.id FROM live_quiz_rounds r JOIN live_quiz_episodes e ON e.id = r.episode_id
      WHERE e.status = 'live' AND e.paused_at IS NULL
        AND ((r.status = 'open' AND r.deadline_at <= NOW())
          OR (r.status = 'answering' AND r.answer_deadline_at <= NOW() - make_interval(secs => :grace)))
      LIMIT 200`,
    { grace: rules.ANSWER_GRACE_MS / 1000 }
  );
  let resolved = 0;
  for (const { id } of due) {
    try {
      if (await resolveRound(id)) resolved += 1;
    } catch (error) {
      console.error('[LiveQuiz] Resolving a round failed:', error.message);
    }
  }
  return resolved;
}

module.exports = { push, pick, skip, openToAll, pause, resume, hand, answer, resolveRound, resolveDue, closeActive, pauseLocked, resumeLocked, arm };
