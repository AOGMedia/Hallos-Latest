/**
 * The quiz room's video call, on GetStream (the same account and keys as live
 * classes, used read-only: nothing here changes how live classes work).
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

function keys() {
  if (testBase()) return { key: 'lq_fake_stream_key', secret: 'lq_fake_stream_secret_for_tests_only' };
  return { key: process.env.STREAM_API_KEY, secret: process.env.STREAM_API_SECRET };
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
    const { key, secret } = keys();
    client = new StreamClient(key, secret, { timeout: 8000, ...(testBase() ? { basePath: testBase() } : {}) });
  }
  return client;
}

const callIdFor = (episodeId) => `lq-${episodeId}`;
const call = (callId) => getClient().video.call(CALL_TYPE, callId);

let systemReady = false;

async function upsertPerson(person) {
  const image = person.avatarUrl && /^https:\/\//i.test(person.avatarUrl) ? { image: person.avatarUrl } : {};
  await getClient().upsertUsers([{ id: String(person.id), name: person.name || `User ${person.id}`, ...image }]);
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

/** Sends one quiz event into the call as the Hallos system user. */
async function broadcast(callId, custom) {
  if (!systemReady) {
    await getClient().upsertUsers([{ id: SYSTEM_USER_ID, name: 'Hallos' }]);
    systemReady = true;
  }
  await call(callId).sendCallEvent({ user_id: SYSTEM_USER_ID, custom });
}

const setRole = (callId, userId, admin) =>
  call(callId).updateCallMembers({ update_members: [{ user_id: String(userId), role: admin ? HOST_ROLE : USER_ROLE }] });

const block = (callId, userId) => call(callId).blockUser({ user_id: String(userId) });

const muteEveryone = (callId, byUserId) =>
  call(callId).muteUsers({ mute_all_users: true, audio: true, muted_by_id: String(byUserId) });

async function endCall(callId) {
  try {
    await call(callId).end();
  } catch (error) {
    if (!/not.?found|ended/i.test(error.message || '')) throw error;
  }
}

module.exports = {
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
};
