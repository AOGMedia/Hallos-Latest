const { LiveQuizError } = require('../errors');
const store = require('../services/store');
const events = require('./events');
const video = require('./video');
const files = require('./recordingFiles');
const { actorIn } = require('./people');
const { iso } = require('./payloads');

/**
 * Recording a quiz room (the host only).
 *
 * The host chooses a mode: 'full' records the whole quiz (from going live to
 * the end), 'manual' only what they start and stop, 'off' nothing. GetStream
 * records the call (cameras and voices); its files sit there behind expiring
 * links until the host decides: Save copies one to our storage (retried by
 * the sweeper until it's there), Discard drops it. Saved recordings are
 * private to the host until they switch one to public.
 */

const MODES = ['off', 'full', 'manual'];
const MAX_ATTEMPTS = 5;
const conflict = (message) => new LiveQuizError(409, message);

/** What everyone in the room sees: the mode and whether it's recording now. */
const stateOf = (row) => ({ mode: MODES.includes(row.record_mode) ? row.record_mode : 'off', on: Boolean(row.recording_since), since: iso(row.recording_since) });

async function asHost(user, episodeId, options) {
  const found = await actorIn(episodeId, user, options);
  if (found.role !== 'host') throw new LiveQuizError(403, 'Only the host can record the quiz.');
  return found;
}

const tell = (row) => events.emit(row.id, 'recording', { recording: stateOf(row) });

const noSession = (error) => /no active session|not.*connected|no participants/i.test(error?.message || '');

async function startNow(row, user) {
  if (!row.call_id || !video.isConfigured()) throw new LiveQuizError(503, 'Recording isn’t available right now. Please try again shortly.');
  try {
    await video.startRecording(row.call_id);
  } catch (error) {
    if (noSession(error)) throw conflict('Recording starts once you’re connected to the room’s video.');
    throw error;
  }
  const [updated] = await store.select(
    'UPDATE live_quiz_episodes SET recording_since = COALESCE(recording_since, NOW()) WHERE id = :id RETURNING *',
    { id: row.id }
  );
  await store.logActivity(row.id, user?.id ?? null, 'recording_started', { mode: updated.record_mode });
  return updated;
}

async function stopNow(row, user) {
  if (row.call_id && video.isConfigured()) await video.stopRecording(row.call_id);
  const [updated] = await store.select('UPDATE live_quiz_episodes SET recording_since = NULL WHERE id = :id RETURNING *', { id: row.id });
  if (row.recording_since) await store.logActivity(row.id, user?.id ?? null, 'recording_stopped', {});
  return updated;
}

/**
 * The host's Record controls: { action: 'mode', mode } chooses what to
 * record (choosing 'full' while live starts it, 'off' stops it), and
 * { action: 'start' | 'stop' } records on demand while live.
 */
async function control(user, episodeId, body = {}) {
  store.assertReady();
  const { row } = await asHost(user, episodeId);
  if (!['open', 'live'].includes(row.status)) throw conflict('The room is closed.');
  const action = body.action;
  let next = row;

  if (action === 'mode') {
    const mode = body.mode;
    if (!MODES.includes(mode)) throw new LiveQuizError(400, 'Choose what to record.', { field: 'mode' });
    [next] = await store.select('UPDATE live_quiz_episodes SET record_mode = :mode WHERE id = :id RETURNING *', { id: row.id, mode });
    if (row.status === 'live' && mode === 'full' && !next.recording_since) next = await startNow(next, user);
    if (mode === 'off' && next.recording_since) next = await stopNow(next, user);
  } else if (action === 'start') {
    if (row.status !== 'live') throw conflict('Recording starts once the quiz is live.');
    if (row.record_mode === 'off') {
      [next] = await store.select("UPDATE live_quiz_episodes SET record_mode = 'manual' WHERE id = :id RETURNING *", { id: row.id });
    }
    if (!next.recording_since) next = await startNow(next, user);
  } else if (action === 'stop') {
    // Stopping a whole-quiz recording hands control to the host: it won't start again by itself.
    if (row.record_mode === 'full') {
      [next] = await store.select("UPDATE live_quiz_episodes SET record_mode = 'manual' WHERE id = :id RETURNING *", { id: row.id });
    }
    if (next.recording_since) next = await stopNow(next, user);
  } else {
    throw new LiveQuizError(400, 'Choose start, stop or a mode.', { field: 'action' });
  }
  tell(next);
  return stateOf(next);
}

/** On going live: a 'full' recording starts by itself (best effort; the host's room retries). */
function autoStart(row) {
  if (row.record_mode !== 'full' || row.recording_since || !row.call_id || !video.isConfigured()) return;
  startNow(row, null)
    .then((next) => tell(next))
    .catch((error) => {
      if (!noSession(error)) console.error('[LiveQuiz] Starting the recording:', error.message);
    });
}

/** On ending (inside the end transaction): stops any recording once it commits. */
async function stopOnEnd(row, transaction) {
  if (!row.recording_since) return;
  await store.run('UPDATE live_quiz_episodes SET recording_since = NULL WHERE id = :id', { id: row.id }, transaction);
  transaction.afterCommit(() => {
    if (row.call_id && video.isConfigured()) {
      video.stopRecording(row.call_id).catch((e) => console.error('[LiveQuiz] Stopping the recording:', e.message));
    }
  });
}

const rowsOf = (episodeId) => store.select('SELECT * FROM live_quiz_recordings WHERE episode_id = :episodeId ORDER BY started_at NULLS LAST, created_at', { episodeId });

const seconds = (start, end) => (start && end ? Math.max(0, Math.round((new Date(end) - new Date(start)) / 1000)) : null);

const savedView = (r) => ({
  id: r.id,
  filename: r.filename,
  status: r.status,
  isPublic: Boolean(r.is_public),
  url: r.status === 'saved' ? r.url : null,
  startedAt: iso(r.started_at),
  endedAt: iso(r.ended_at),
  seconds: seconds(r.started_at, r.ended_at),
});

/** GetStream's files for this quiz (empty when there's no call, or video isn't set up). */
async function streamFiles(row) {
  if (!row.call_id || !video.isConfigured()) return [];
  return video.listRecordings(row.call_id);
}

/**
 * The host's recordings: ones not decided yet (with a preview link that
 * expires, so it's read fresh each time), saving, saved and failed ones.
 * `processing` says a file may still be on its way (GetStream takes a minute
 * or two after recording stops).
 */
async function list(user, episodeId) {
  store.assertReady();
  const { row } = await asHost(user, episodeId);
  const [stream, rows, [{ recorded }]] = await Promise.all([
    streamFiles(row).catch((error) => {
      console.error('[LiveQuiz] Listing recordings:', error.message);
      return null;
    }),
    rowsOf(row.id),
    store.select("SELECT EXISTS (SELECT 1 FROM live_quiz_activity WHERE episode_id = :id AND action = 'recording_started') AS recorded", { id: row.id }),
  ]);
  const decided = new Map(rows.map((r) => [r.filename, r]));
  const waiting = (stream ?? [])
    .filter((f) => !decided.has(f.filename))
    .map((f) => ({
      id: null,
      filename: f.filename,
      status: 'ready',
      isPublic: false,
      url: null,
      previewUrl: f.url,
      startedAt: f.startedAt,
      endedAt: f.endedAt,
      seconds: seconds(f.startedAt, f.endedAt),
    }));
  const kept = rows.filter((r) => r.status !== 'discarded').map(savedView);
  const endedRecently = row.ended_at && Date.now() - new Date(row.ended_at).getTime() < 15 * 60_000;
  return {
    recording: stateOf(row),
    recordings: [...waiting, ...kept].sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? ''))),
    processing: Boolean(recorded) && (Boolean(row.recording_since) || Boolean(endedRecently)) && waiting.length + kept.length === 0,
    unavailable: stream === null,
    canSave: files.isConfigured(),
  };
}

/** Save or discard one of GetStream's files. */
async function decide(user, episodeId, { filename, action } = {}) {
  store.assertReady();
  if (typeof filename !== 'string' || !filename) throw new LiveQuizError(400, 'Choose a recording.', { field: 'filename' });
  if (!['save', 'discard'].includes(action)) throw new LiveQuizError(400, 'Choose save or discard.', { field: 'action' });
  const { row } = await asHost(user, episodeId);
  const [existing] = await store.select('SELECT * FROM live_quiz_recordings WHERE episode_id = :id AND filename = :filename', { id: row.id, filename });

  if (action === 'discard') {
    if (existing?.status === 'saved' && existing.storage_key) {
      await files.remove(existing.storage_key).catch((e) => console.error('[LiveQuiz] Removing a saved recording:', e.message));
    }
    const file = existing ? null : (await streamFiles(row)).find((f) => f.filename === filename);
    if (!existing && !file) throw new LiveQuizError(404, 'That recording isn’t there any more.');
    await store.run(
      `INSERT INTO live_quiz_recordings (episode_id, filename, status, started_at, ended_at)
       VALUES (:id, :filename, 'discarded', :startedAt, :endedAt)
       ON CONFLICT (episode_id, filename) DO UPDATE SET status = 'discarded', is_public = false, url = NULL, storage_key = NULL`,
      { id: row.id, filename, startedAt: file?.startedAt ?? null, endedAt: file?.endedAt ?? null }
    );
    if (file && row.call_id) video.deleteRecording(row.call_id, file.session, filename).catch(() => {});
    await store.logActivity(row.id, user.id, 'recording_discarded', { filename });
    return list(user, episodeId);
  }

  if (existing && ['saving', 'saved'].includes(existing.status)) return list(user, episodeId);
  if (!files.isConfigured()) throw new LiveQuizError(503, 'Saving recordings isn’t set up yet. Please try again later.');
  const file = (await streamFiles(row)).find((f) => f.filename === filename);
  if (!file) throw new LiveQuizError(404, 'That recording isn’t there any more.');
  const [saved] = await store.select(
    `INSERT INTO live_quiz_recordings (episode_id, filename, status, started_at, ended_at)
     VALUES (:id, :filename, 'saving', :startedAt, :endedAt)
     ON CONFLICT (episode_id, filename) DO UPDATE SET status = 'saving', attempts = 0, last_error = NULL
     RETURNING *`,
    { id: row.id, filename, startedAt: file.startedAt, endedAt: file.endedAt }
  );
  await store.logActivity(row.id, user.id, 'recording_saved', { filename });
  copySoon(saved);
  return list(user, episodeId);
}

/** A saved recording shown on the quiz page for everyone, or back to the host only. */
async function setPublic(user, episodeId, recordingId, on) {
  store.assertReady();
  const { row } = await asHost(user, episodeId);
  const [updated] = await store.select(
    "UPDATE live_quiz_recordings SET is_public = :on WHERE id = :recordingId AND episode_id = :id AND status = 'saved' RETURNING *",
    { id: row.id, recordingId: String(recordingId), on: Boolean(on) }
  ).catch(() => []);
  if (!updated) throw new LiveQuizError(404, 'Only a saved recording can be shared.');
  await store.logActivity(row.id, user.id, on ? 'recording_public' : 'recording_private', { recordingId: updated.id });
  return savedView(updated);
}

/** Public replays of a quiz, for its page. */
async function replaysOf(episodeId) {
  const rows = await store.select(
    "SELECT * FROM live_quiz_recordings WHERE episode_id = :episodeId AND status = 'saved' AND is_public ORDER BY started_at NULLS LAST",
    { episodeId }
  );
  return rows.map((r) => ({ id: r.id, url: r.url, startedAt: iso(r.started_at), seconds: seconds(r.started_at, r.ended_at) }));
}

// ---------------------------------------------------------------- copying

const copying = new Set();

/** Copies one recording to our storage. Never throws; failures are retried by the sweeper. */
async function copyOne(rec) {
  if (copying.has(rec.id)) return;
  copying.add(rec.id);
  try {
    const [episode] = await store.select('SELECT id, call_id FROM live_quiz_episodes WHERE id = :id', { id: rec.episode_id });
    const file = episode ? (await streamFiles(episode)).find((f) => f.filename === rec.filename) : null;
    if (!file) throw new Error('The file is no longer on GetStream');
    const key = `upload/quiz-recordings/${rec.episode_id}/${rec.filename.replace(/[^\w.-]+/g, '_')}`;
    const url = await files.copyFrom(file.url, key);
    await store.run(
      "UPDATE live_quiz_recordings SET status = 'saved', storage_key = :key, url = :url, saved_at = NOW(), last_error = NULL WHERE id = :id AND status = 'saving'",
      { id: rec.id, key, url }
    );
  } catch (error) {
    const attempts = Number(rec.attempts ?? 0) + 1;
    await store
      .run('UPDATE live_quiz_recordings SET attempts = :attempts, last_error = :message, status = :status WHERE id = :id AND status = \'saving\'', {
        id: rec.id,
        attempts,
        message: String(error.message || error).slice(0, 500),
        status: attempts >= MAX_ATTEMPTS ? 'failed' : 'saving',
      })
      .catch(() => {});
    console.error('[LiveQuiz] Saving a recording:', error.message);
  } finally {
    copying.delete(rec.id);
  }
}

function copySoon(rec) {
  setImmediate(() => void copyOne(rec));
}

/** Sweeper: recordings still saving (a restart, or a failed copy). */
async function saveDue() {
  if (!files.isConfigured()) return 0;
  const rows = await store.select(
    "SELECT * FROM live_quiz_recordings WHERE status = 'saving' AND attempts < :max ORDER BY created_at LIMIT 5",
    { max: MAX_ATTEMPTS }
  );
  for (const rec of rows) await copyOne(rec);
  return rows.length;
}

/** Waits for copies in flight (tests). */
const idle = async () => {
  while (copying.size) await new Promise((resolve) => setTimeout(resolve, 20));
};

module.exports = { MODES, stateOf, control, autoStart, stopOnEnd, list, decide, setPublic, replaysOf, copyOne, saveDue, idle };
