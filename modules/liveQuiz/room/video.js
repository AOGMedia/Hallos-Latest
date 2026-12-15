/**
 * The quiz room's video call, on GetStream.
 *
 * Quiz classes can have their own GetStream account, so a busy quiz night can't
 * use up the live classes' limits (and each shows on its own bill): set
 * LIVE_QUIZ_STREAM_API_KEY and LIVE_QUIZ_STREAM_API_SECRET. Until both are set,
 * quizzes use the live classes' account (STREAM_API_KEY / STREAM_API_SECRET),
 * read-only: nothing here changes how live classes work. Switch accounts while
 * no quiz is live, as a call stays on the account that created it.
 *
 * Each episode has one call, `lq-<episode id>`, on Stream's "default" call
 * type. The host and co-hosts are call admins; contestants and viewers are
 * users (viewers simply never publish). Quiz events are sent into the call as
 * custom events from the Hallos system user, which no browser can send as.
 *
 * Tests: with NODE_ENV=test and LIVE_QUIZ_STREAM_BASE_FOR_TESTS set, calls go to
 * that local fake with made-up keys, so the real GetStream is never reached.
 */
const CALL_TYPE = 'default';
const HOST_ROLE = 'admin';
const USER_ROLE = 'user';
const SYSTEM_USER_ID = 'hallos-system';
const TOKEN_SECONDS = 6 * 60 * 60;

const testBase = () => (process.env.NODE_ENV === 'test' ? process.env.LIVE_QUIZ_STREAM_BASE_FOR_TESTS || '' : '');

/**
 * Which GetStream account quizzes use: their own when both of its keys are set,
 * otherwise the live classes' one. Half a pair is ignored (with a warning), so a
 * missing secret can't leave quizzes with a key that doesn't work.
 */
function accountFrom(env) {
  const own = { key: (env.LIVE_QUIZ_STREAM_API_KEY || '').trim(), secret: (env.LIVE_QUIZ_STREAM_API_SECRET || '').trim() };
  if (own.key && own.secret) return { ...own, account: 'quiz' };
  return { key: env.STREAM_API_KEY, secret: env.STREAM_API_SECRET, account: 'shared', halfSet: Boolean(own.key || own.secret) };
}

let warned = false;
function keys() {
  if (testBase()) return { key: 'lq_fake_stream_key', secret: 'lq_fake_stream_secret_for_tests_only', account: 'test' };
  const chosen = accountFrom(process.env);
  if (chosen.halfSet && !warned) {
    warned = true;
    console.warn('[LiveQuiz] Only one of LIVE_QUIZ_STREAM_API_KEY / LIVE_QUIZ_STREAM_API_SECRET is set; quizzes use the live classes’ GetStream account until both are.');
  }
  return chosen;
}

const isConfigured = () => {
  const k = keys();
  return Boolean(k.key && k.secret);
};

let client = null;
function getClient() {
  if (!client) {
    // Loaded on first use, like the live class service, so the module never
    // needs the SDK at boot.
    const { StreamClient } = require('@stream-io/node-sdk');
    const { key, secret, account } = keys();
    client = new StreamClient(key, secret, { timeout: 8000, ...(testBase() ? { basePath: testBase() } : {}) });
    if (account !== 'test') console.log(`[LiveQuiz] Video on ${account === 'quiz' ? 'the quiz classes’ own' : 'the live classes’'} GetStream account`);
  }
  return client;
}

const callIdFor = (episodeId) => `lq-${episodeId}`;
const call = (callId) => getClient().video.call(CALL_TYPE, callId);

let systemReady = false;

/**
 * People already saved to GetStream by this server, with the name and picture
 * sent, so rejoining (or 300 people opening the room at once, some twice)
 * doesn't repeat the same request. Kept for as long as a call token lasts; a
 * changed name or picture is sent again. Only successes are remembered.
 */
const saved = new Map(); // id -> { fingerprint, at, pending? }
const SAVED_MAX = 20_000;

async function upsertPerson(person) {
  const image = person.avatarUrl && /^https:\/\//i.test(person.avatarUrl) ? { image: person.avatarUrl } : {};
  const user = { id: String(person.id), name: person.name || `User ${person.id}`, ...image };
  const fingerprint = `${user.name}|${user.image || ''}`;
  const known = saved.get(user.id);
  if (known && known.fingerprint === fingerprint) {
    if (known.pending) return known.pending;
    if (Date.now() - known.at < TOKEN_SECONDS * 1000) return undefined;
  }
  const pending = getClient().upsertUsers([user]);
  saved.set(user.id, { fingerprint, at: Date.now(), pending });
  try {
    await pending;
    if (saved.size > SAVED_MAX) saved.clear();
    saved.set(user.id, { fingerprint, at: Date.now() });
  } catch (error) {
    saved.delete(user.id);
    throw error;
  }
  return undefined;
}

/** Creates the call (safe to repeat). */
async function openCall(callId, host, { episodeId }) {
  await upsertPerson(host);
  await call(callId).getOrCreate({
    data: {
      created_by_id: String(host.id),
      members: [{ user_id: String(host.id), role: HOST_ROLE }],
      custom: { live_quiz_episode_id: String(episodeId) },
    },
  });
}

/** What a browser needs to join the call. Tokens are signed locally (no network). */
function credentials(callId, userId, { admin }) {
  const { key } = keys();
  return {
    apiKey: key,
    callType: CALL_TYPE,
    callId,
    userId: String(userId),
    token: getClient().generateCallToken({
      user_id: String(userId),
      call_cids: [`${CALL_TYPE}:${callId}`],
      role: admin ? HOST_ROLE : USER_ROLE,
      validity_in_seconds: TOKEN_SECONDS,
    }),
  };
}

/**
 * Whether GetStream turned a request away for a moment (too many requests, or
 * its own server error) so that trying again shortly may work. Timeouts and
 * network failures aren't retried: the request already waited, and rooms
 * catch up by reloading when they see a gap.
 */
const retryable = (error) => {
  const status = Number(error?.metadata?.responseCode ?? error?.status);
  return status === 429 || (status >= 500 && status < 600);
};

const RETRY_WAITS_MS = [300, 1000];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `send`, trying again after short waits when GetStream is briefly busy. */
async function withRetry(send, waits = RETRY_WAITS_MS) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (attempt >= waits.length || !retryable(error)) throw error;
      await pause(waits[attempt]);
    }
  }
}

/** Sends one quiz event into the call as the Hallos system user. */
async function broadcast(callId, custom) {
  if (!systemReady) {
    await withRetry(() => getClient().upsertUsers([{ id: SYSTEM_USER_ID, name: 'Hallos' }]));
    systemReady = true;
  }
  await withRetry(() => call(callId).sendCallEvent({ user_id: SYSTEM_USER_ID, custom }));
}

const setRole = (callId, userId, admin) =>
  call(callId).updateCallMembers({ update_members: [{ user_id: String(userId), role: admin ? HOST_ROLE : USER_ROLE }] });

const block = (callId, userId) => call(callId).blockUser({ user_id: String(userId) });

const muteEveryone = (callId, byUserId) =>
  call(callId).muteUsers({ mute_all_users: true, audio: true, muted_by_id: String(byUserId) });

// ---------------------------------------------------------------- recording
// GetStream records the call itself (cameras and voices, in its own layout),
// not the website's question card. Files stay on GetStream for a limited time
// behind expiring links; the host's saved ones are copied to our storage.
const RECORDING_TYPE = 'composite';

/** Starts recording. Already running counts as started. */
async function startRecording(callId) {
  try {
    await withRetry(() => call(callId).startRecording({ recording_type: RECORDING_TYPE }));
  } catch (error) {
    if (/already/i.test(error.message || '')) return;
    throw error;
  }
}

/** Stops recording. Not running counts as stopped. */
async function stopRecording(callId) {
  try {
    await withRetry(() => call(callId).stopRecording({ recording_type: RECORDING_TYPE }));
  } catch (error) {
    if (/not (being )?record|egress is not running|no active|not.?found/i.test(error.message || '')) return;
    throw error;
  }
}

/** The call's finished recordings, with fresh (expiring) links. None if the call is gone. */
async function listRecordings(callId) {
  try {
    const answer = await withRetry(() => call(callId).listRecordings());
    return (answer.recordings || []).map((r) => ({
      filename: r.filename,
      url: r.url,
      session: r.session_id ?? null,
      startedAt: r.start_time ?? null,
      endedAt: r.end_time ?? null,
    }));
  } catch (error) {
    if (/not.?found/i.test(error.message || '') || Number(error?.metadata?.responseCode) === 404) return [];
    throw error;
  }
}

/** Removes a recording from GetStream (best effort; it expires there anyway). */
async function deleteRecording(callId, session, filename) {
  if (!session) return;
  await call(callId).deleteRecording({ session, filename });
}

async function endCall(callId) {
  try {
    await call(callId).end();
  } catch (error) {
    if (!/not.?found|ended/i.test(error.message || '')) throw error;
  }
}

/**
 * How many people are in the call right now, or null if Stream doesn't answer
 * within `timeoutMs` (staff screens show a dash then; nothing waits on it).
 */
async function watching(callId, timeoutMs = 3000) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const answer = await Promise.race([call(callId).get().catch(() => null), timeout]);
    const session = answer?.call?.session;
    if (!session) return answer ? 0 : null;
    const byRole = Object.values(session.participants_count_by_role || {}).reduce((s, n) => s + (Number(n) || 0), 0);
    return byRole || (session.participants?.length ?? 0) + (Number(session.anonymous_participant_count) || 0);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  watching,
  startRecording,
  stopRecording,
  listRecordings,
  deleteRecording,
  CALL_TYPE,
  SYSTEM_USER_ID,
  isConfigured,
  callIdFor,
  upsertPerson,
  openCall,
  credentials,
  broadcast,
  setRole,
  block,
  muteEveryone,
  endCall,
  accountFrom,
  retryable,
  withRetry,
  accountName: () => keys().account,
};
