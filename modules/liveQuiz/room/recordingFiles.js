const { Readable } = require('stream');

/**
 * Where saved quiz recordings go: the site's object storage (R2, or S3 via
 * the legacy variables; see services/s3Service.js). Files stream straight
 * from GetStream's link into storage, never through memory.
 *
 * Tests: with NODE_ENV=test and LIVE_QUIZ_RECORDINGS_FOR_TESTS=memory, files
 * are kept in memory instead (readable with storedForTests()).
 */
const memory = new Map();
const inMemory = () => process.env.NODE_ENV === 'test' && process.env.LIVE_QUIZ_RECORDINGS_FOR_TESTS === 'memory';
const s3 = () => require('../../../services/s3Service');

const isConfigured = () => (inMemory() ? true : s3().isStorageConfigured());

async function download(url) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Downloading the recording failed (${res.status})`);
  return res;
}

/** Copies the file at `url` to `key`; returns its public URL. */
async function copyFrom(url, key) {
  const res = await download(url);
  if (inMemory()) {
    memory.set(key, Buffer.from(await res.arrayBuffer()));
    return `https://recordings.test/${key}`;
  }
  const { s3: client, bucket, buildPublicUrl } = s3();
  const answer = await client
    .upload({ Bucket: bucket, Key: key, Body: Readable.fromWeb(res.body), ContentType: 'video/mp4', ContentDisposition: 'inline' })
    .promise();
  return buildPublicUrl(key, answer.Location);
}

async function remove(key) {
  if (inMemory()) {
    memory.delete(key);
    return;
  }
  const { s3: client, bucket } = s3();
  await client.deleteObject({ Bucket: bucket, Key: key }).promise();
}

const storedForTests = () => memory;

module.exports = { isConfigured, copyFrom, remove, storedForTests };
