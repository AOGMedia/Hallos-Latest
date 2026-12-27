/**
 * Whop webhook signatures (the Standard Webhooks scheme).
 *
 * Whop signs `{webhook-id}.{webhook-timestamp}.{raw body}` with HMAC-SHA256 and
 * sends `webhook-signature: v1,<base64>` (several space-separated entries while
 * a secret is being rotated). For Whop's `ws_…` secrets the HMAC key is the
 * whole secret as text, prefix included (Whop's docs: don't base64-decode it).
 * Standard `whsec_…` secrets are base64 after the prefix, as the spec says.
 *
 * Checks, in order: all three headers present, timestamp within five minutes
 * (stale or future events are replays), and a constant-time signature match.
 */
const crypto = require('crypto');

const TOLERANCE_SECONDS = 5 * 60;

class WebhookSignatureError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

function keyFor(secret) {
  const value = String(secret);
  if (value.startsWith('whsec_')) return Buffer.from(value.slice('whsec_'.length), 'base64');
  return Buffer.from(value, 'utf8');
}

function sign(secret, id, timestamp, rawBody) {
  return crypto.createHmac('sha256', keyFor(secret)).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
}

const header = (headers, name) => {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * Verifies a delivery against one or more secrets ([{ mode, secret }]).
 * Returns { mode, id, timestamp } for the secret that signed it.
 * `rawBody` must be the exact bytes Whop sent (a string or Buffer).
 */
function verify({ rawBody, headers, secrets, now = Date.now(), toleranceSeconds = TOLERANCE_SECONDS }) {
  const id = header(headers, 'webhook-id');
  const timestamp = header(headers, 'webhook-timestamp');
  const signatures = header(headers, 'webhook-signature');
  if (!id || !timestamp || !signatures) throw new WebhookSignatureError('Missing webhook signature headers.');
  if (!/^\d{1,12}$/.test(String(timestamp))) throw new WebhookSignatureError('Bad webhook timestamp.');
  const age = Math.abs(Math.floor(now / 1000) - Number(timestamp));
  if (age > toleranceSeconds) throw new WebhookSignatureError('Webhook timestamp is outside the allowed window.');

  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const offered = String(signatures)
    .split(' ')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith('v1,'))
    .map((entry) => entry.slice(3));
  if (!offered.length) throw new WebhookSignatureError('No v1 signature offered.');

  for (const { mode, secret } of secrets) {
    if (!secret) continue;
    const expected = sign(secret, id, timestamp, body);
    if (offered.some((candidate) => safeEqual(candidate, expected))) return { mode, id: String(id), timestamp: Number(timestamp) };
  }
  throw new WebhookSignatureError('Webhook signature doesn’t match.');
}

/** Builds the headers Whop would send (for tests and the local fake). */
function headersFor(secret, rawBody, { id = `msg_${crypto.randomBytes(12).toString('hex')}`, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${sign(secret, id, timestamp, String(rawBody))}`,
  };
}

module.exports = { verify, sign, headersFor, WebhookSignatureError, TOLERANCE_SECONDS };
