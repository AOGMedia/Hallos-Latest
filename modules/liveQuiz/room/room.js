const crypto = require('crypto');
const sequelize = require('../../../config/db');
const { LiveQuizError } = require('../errors');
const { setting } = require('../settings');
const rules = require('../rules/game');
const store = require('../services/store');
const discovery = require('../services/discovery');
const data = require('./data');
const events = require('./events');
const trouble = require('./trouble');
const game = require('./game');
const state = require('./state');
const video = require('./video');
const { actorIn, assertRunsGame } = require('./people');

/**
 * The quiz room around the game: joining (video credentials, role and the full
 * state), going live, ending, the host's presence, co-hosts and moderation.
 */

const conflict = (message) => new LiveQuizError(409, message);
const ROOM_STATUSES = ['open', 'live', 'ended'];
const seatId = (seat) => crypto.createHash('sha256').update(seat).digest('hex').slice(0, 10);

async function assertCanEnter(user, row) {
  if (Number(row.host_id) === Number(user.id)) return;
  if (!(await discovery.canSee(user))) throw store.notFound();
  if (row.status === 'cancelled') throw conflict('This quiz was cancelled.');
  if (!ROOM_STATUSES.includes(row.status)) throw store.notFound();
}

/** Whether the room's call should be open yet: live, or open within the go-live window. */
const callOpen = (row, now = new Date()) =>
  row.status === 'live' ||
  (row.status === 'open' && row.starts_at && now.getTime() >= new Date(row.starts_at).getTime() - setting('go_live_early_minutes') * 60_000);

/** Creates the episode's call once (safe if two people join at the same moment). */
// Calls being created right now, by episode: when many people open the room at
// the same moment, only the first one asks GetStream to create the call.
const opening = new Map();
// Calls already open, by episode: a join that read the episode a moment before
// the call id was saved doesn't ask GetStream again.
const opened = new Map();

async function ensureCall(row) {
  if (row.call_id) return row.call_id;
  if (opened.has(row.id)) return opened.get(row.id);
  if (!video.isConfigured()) throw new LiveQuizError(503, 'Live video isn’t available right now. Please try again shortly.');
  if (!opening.has(row.id)) {
    const callId = video.callIdFor(row.id);
    const work = (async () => {
      await video.openCall(callId, await data.person(row.host_id), { episodeId: row.id }).catch((error) => {
        trouble.record('call', { episodeId: row.id, message: error.message });
        throw error;
      });
      await store.run('UPDATE live_quiz_episodes SET call_id = :callId WHERE id = :id AND call_id IS NULL', { id: row.id, callId });
      if (opened.size > 1000) opened.clear();
      opened.set(row.id, callId);
      return callId;
    })();
    opening.set(row.id, work);
    // Forgotten once settled: a failure can be tried again by the next join.
    work.then(
      () => opening.delete(row.id),
      () => opening.delete(row.id)
    );
  }
  return opening.get(row.id);
}

async function credentialsFor(row, user, role) {
  if (!callOpen(row)) return null;
  const callId = await ensureCall(row);
  await video.upsertPerson(await data.person(user.id));
  const admin = rules.runsGame(role);
  if (role === 'cohost') video.setRole(callId, user.id, true).catch((e) => console.error('[LiveQuiz] Co-host call role:', e.message));
  return video.credentials(callId, user.id, { admin });
}

/**
 * Joins the room. Contestants get a new seat: this device plays, any older
 * one becomes a viewer. Returns { role, seat?, video, state }.
 */
async function join(user, episodeId) {
  store.assertReady();
  const first = await store.loadEpisode(episodeId);
  await assertCanEnter(user, first);
  const { row, member, role } = await actorIn(episodeId, user);
  const seat = role === 'contestant' && row.status !== 'ended' ? crypto.randomBytes(16).toString('base64url') : null;
  const saved = await data.upsertMember(row.id, user.id, { seat });
  if (seat && member?.seat) events.emit(row.id, 'seat', { userId: user.id, seatId: seatId(seat) });
  const videoCredentials = row.status === 'ended' ? null : await credentialsFor(row, user, role);
  const fresh = await store.loadEpisode(row.id);
  return {
    role,
    ...(seat ? { seat, seatId: seatId(seat) } : {}),
    video: videoCredentials,
    state: await state.snapshot(fresh, { userId: user.id, role, member: saved }),
  };
}

async function snapshotFor(user, episodeId) {
  store.assertReady();
  const { row, member, role } = await actorIn(episodeId, user);
  await assertCanEnter(user, row);
  // Polling reads may share the room's common part for up to a second (never the host's).
  return state.snapshot(row, { userId: user.id, role, member, shared: true });
}

/** The host and co-hosts ping every ~15 s while their room is open. */
async function heartbeat(user, episodeId) {
  store.assertReady();
  const { row, role } = await actorIn(episodeId, user);
  assertRunsGame(role);
  if (row.status !== 'live') return { status: row.status, serverTime: new Date().toISOString() };
  if (role === 'cohost') {
    await data.touchMember(row.id, user.id);
  } else {
    await data.setLive(row.id, { hostSeenAt: new Date() });
    // The host is back: lift the automatic "be right back" pause.
    if (row.paused_at && row.pause_reason === 'host_away') {
      await sequelize.transaction(async (transaction) => {
        const locked = await store.loadEpisode(row.id, { transaction, lock: true });
        if (locked.pause_reason === 'host_away') await game.resumeLocked(locked, transaction);
      });
    }
  }
  return { status: row.status, serverTime: new Date().toISOString() };
}

/** Quizzes live right now, other than this one. */
async function liveNowCount(episodeId, transaction) {
  const [{ count }] = await store.select(
    "SELECT COUNT(*)::int AS count FROM live_quiz_episodes WHERE status = 'live' AND id <> :id",
    { id: episodeId },
    transaction
  );
  return count;
}

async function goLive(user, episodeId) {
  store.assertReady();
  const { row, role } = await actorIn(episodeId, user);
  if (role !== 'host') throw new LiveQuizError(403, 'Only the host can go live.');
  const block = rules.goLiveBlock({
    status: row.status,
    startsAt: row.starts_at,
    now: new Date(),
    earlyMinutes: setting('go_live_early_minutes'),
    noShowMinutes: setting('no_show_minutes'),
  });
  if (block) throw conflict(block);
  const maxLive = setting('live_at_once_max');
  // A quick look first, so a quiz that can't go live doesn't open a call.
  if (row.status !== 'live' && maxLive > 0) {
    const full = rules.liveAtOnceBlock({ liveNow: await liveNowCount(row.id), max: maxLive });
    if (full) throw conflict(full);
  }
  await ensureCall(row); // the network call happens before the transaction, never inside it

  const contestants = await sequelize.transaction(async (transaction) => {
    const locked = await store.loadEpisode(row.id, { transaction, lock: true });
    const [{ count }] = await store.select(
      "SELECT COUNT(*)::int AS count FROM live_quiz_registrations WHERE episode_id = :id AND status = 'confirmed'",
      { id: locked.id },
      transaction
    );
    if (locked.status === 'live') return count;
    if (locked.status !== 'open') throw conflict('This quiz isn’t ready to go live.');
    if (maxLive > 0) {
      // One host at a time past this point, so two can't take the last place together.
      await store.select("SELECT pg_advisory_xact_lock(hashtext('live_quiz_go_live'))", {}, transaction);
      const full = rules.liveAtOnceBlock({ liveNow: await liveNowCount(locked.id, transaction), max: maxLive });
      if (full) throw conflict(full);
    }
    const now = new Date();
    await data.setLive(locked.id, { status: 'live', liveAt: now, hostSeenAt: now }, transaction);
    await store.logActivity(locked.id, user.id, 'went_live', { contestants: count }, transaction);
    transaction.afterCommit(() => events.emit(locked.id, 'live', { liveAt: now.toISOString() }));
    return count;
  });
  const joined = await join(user, row.id);
  // "Record the whole quiz": starts now if the host is already connected (their room retries otherwise).
  require('./recording').autoStart(await store.loadEpisode(row.id));
  return { ...joined, warning: contestants === 0 ? 'Nobody has registered yet. You can still go live, and unused rewards go back to you.' : null };
}

/**
 * Ends a live quiz (caller holds the episode lock): closes any open question,
 * marks it ended, and tells the room. Results are paid out from the standings.
 */
async function finishLocked(row, { reason, actorId }, transaction) {
  const closed = await game.closeActive(row, transaction);
  await require('./recording').stopOnEnd(row, transaction);
  await data.setLive(row.id, { status: 'ended', endedAt: new Date(), endReason: reason, pausedAt: null, pauseReason: null }, transaction);
  const progress = await data.progress(row.id, transaction);
  await store.logActivity(row.id, actorId ?? null, 'ended', { reason, played: progress.played, total: progress.total }, transaction);
  transaction.afterCommit(() => {
    if (closed) events.emit(row.id, 'round_skipped', { roundId: closed.round.id, correctIndex: closed.question.correct_index });
    events.emit(row.id, 'ended', { reason });
    closeCallLater(row);
    // Pay out now; the minute sweep retries if this doesn't go through.
    require('../services/payouts').settleSoon(row.id);
  });
}

/** Ends the call a little after the quiz, so everyone sees the results first. */
function closeCallLater(row) {
  if (!row.call_id || !video.isConfigured()) return;
  const timer = setTimeout(() => video.endCall(row.call_id).catch((e) => console.error('[LiveQuiz] Ending the call:', e.message)), 90_000);
  timer.unref?.();
}

async function end(user, episodeId) {
  store.assertReady();
  return sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    if (row.status === 'ended') return { status: 'ended' };
    if (row.status !== 'live') throw conflict('The quiz isn’t live.');
    const progress = await data.progress(row.id, transaction);
    const block = rules.endBlock({ role, played: progress.played, total: progress.total });
    if (block) throw new LiveQuizError(403, block);
    await finishLocked(row, { reason: role === 'cohost' ? 'cohost' : 'host', actorId: user.id }, transaction);
    return { status: 'ended' };
  });
}

/** Makes someone in the room a co-host, or a regular member again (host only). */
async function setCohost(user, episodeId, { userId, on }) {
  store.assertReady();
  const target = Number(userId);
  if (!Number.isInteger(target)) throw new LiveQuizError(400, 'Choose a person.', { field: 'userId' });
  const result = await sequelize.transaction(async (transaction) => {
    const { row, role } = await actorIn(episodeId, user, { transaction, lock: true });
    if (role !== 'host') throw new LiveQuizError(403, 'Only the host can choose co-hosts.');
    if (target === Number(row.host_id)) throw conflict('You’re already the host.');
    const member = await data.memberOf(row.id, target, transaction);
    if (!member || member.removed) throw conflict('They need to be in the room first.');
    await data.setMember(row.id, target, { cohost: Boolean(on) }, transaction);
    // A co-host never answers: their hand comes down.
    if (on) {
      await store.run(
        "UPDATE live_quiz_hands SET state = 'down' WHERE episode_id = :episodeId AND user_id = :target AND state = 'up'",
        { episodeId: row.id, target },
        transaction
      );
    }
    await store.logActivity(row.id, user.id, on ? 'cohost_added' : 'cohost_removed', { userId: target }, transaction);
    return { row, cohosts: await data.cohostsOf(row.id, transaction) };
  });
  const list = result.cohosts.map((c) => ({ userId: c.user_id, name: data.nameOf(c) }));
  events.emit(result.row.id, 'cohosts', { cohosts: list });
  if (result.row.call_id && video.isConfigured()) {
    video.setRole(result.row.call_id, target, Boolean(on)).catch((e) => console.error('[LiveQuiz] Co-host call role:', e.message));
  }
  return { cohosts: list };
}

/** Mute or unmute someone's chat, remove a viewer, slow mode, or mute everyone's mic. */
async function moderate(user, episodeId, body) {
  store.assertReady();
  const input = rules.cleanModeration(body);
  if (input.error) throw new LiveQuizError(400, input.error, { field: 'action' });
  const { row, role } = await actorIn(episodeId, user);
  assertRunsGame(role);
  if (!['open', 'live'].includes(row.status)) throw conflict('The room is closed.');

  if (input.action === 'slow_mode') {
    await data.setLive(row.id, { slowModeSeconds: input.seconds });
    events.emit(row.id, 'moderation', { action: 'slow_mode', seconds: input.seconds });
    return { slowModeSeconds: input.seconds };
  }
  if (input.action === 'mute_all') {
    if (row.call_id && video.isConfigured()) await video.muteEveryone(row.call_id, user.id).catch((e) => console.error('[LiveQuiz] Mute all:', e.message));
    events.emit(row.id, 'moderation', { action: 'mute_all' });
    return { mutedAll: true };
  }

  const target = await actorIn(row.id, { id: input.userId }).catch(() => null);
  if (!target) throw conflict('They’re not in this room.');
  if (target.role === 'host' || (target.role === 'cohost' && role !== 'host')) throw new LiveQuizError(403, 'You can’t do that to the host.');
  if (input.action === 'remove') {
    if (target.role === 'contestant') throw conflict('Contestants can’t be removed. Mute their chat instead.');
    await data.setMember(row.id, input.userId, { removed: true, cohost: false, chatMuted: true });
    if (row.call_id && video.isConfigured()) await video.block(row.call_id, input.userId).catch((e) => console.error('[LiveQuiz] Removing from the call:', e.message));
    await store.logActivity(row.id, user.id, 'removed_from_room', { userId: input.userId });
  } else {
    await data.setMember(row.id, input.userId, { chatMuted: input.action === 'mute_chat' });
  }
  events.emit(row.id, 'moderation', { action: input.action, userId: input.userId });
  return { action: input.action, userId: input.userId };
}

async function leaderboard(user, episodeId) {
  store.assertReady();
  const { row } = await actorIn(episodeId, user);
  await assertCanEnter(user, row);
  return state.leaderboard(row, user.id);
}

async function results(user, episodeId) {
  store.assertReady();
  const { row } = await actorIn(episodeId, user);
  await assertCanEnter(user, row);
  if (row.status !== 'ended') throw conflict('Results show once the quiz ends.');
  return state.results(row, user.id);
}

module.exports = { join, snapshotFor, heartbeat, goLive, end, finishLocked, setCohost, moderate, leaderboard, results, callOpen, seatId, closeCallLater };
