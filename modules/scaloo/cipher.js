/**
 * Loads Scaloo's crypto-helper.js, which must stay exactly as they supplied it. That file reads its key
 * from SECRET_KEY the moment it loads (and throws if it is missing). Hallos keeps the key as
 * SCALOO_SECRET_KEY and passes it to the file directly, and a missing or wrong key disables the
 * connector instead of stopping the whole server from starting.
 *
 * Two readings of the shared key are accepted. Their quickstart base64-decodes it; their live sender
 * uses the SHA-256 of the key text. Both come from the same secret, and each reply is sealed with
 * whichever one the request used.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HELPER = path.join(__dirname, 'crypto-helper.js');
let loaded;

const readKey = () => String(process.env.SCALOO_SECRET_KEY || '').trim().replace(/^["']|["']$/g, '');

const load = () => {
  const key = readKey();
  if (!key) return { ciphers: [], reason: 'SCALOO_SECRET_KEY is not set' };
  if (Buffer.from(key, 'base64').length !== 32) return { ciphers: [], reason: 'SCALOO_SECRET_KEY is not base64 for exactly 32 bytes' };

  const hashed = crypto.createHash('sha256').update(key).digest('base64');
  return { ciphers: [helperFor(key), helperFor(hashed)], reason: null };
};

/**
 * A separate copy of their helper bound to one key. The file is run with its own stand-in for
 * `process`, so it gets the key it expects without SECRET_KEY ever being set for the rest of the app.
 */
const helperFor = (key) => {
  const holder = { exports: {} };
  const run = new Function('require', 'module', 'process', fs.readFileSync(HELPER, 'utf8'));
  run(require, holder, { env: { SECRET_KEY: key } });
  return holder.exports;
};

/** { encrypt, decrypt } for the documented key, or null while the connector is not configured. */
const getCipher = () => {
  if (!loaded) loaded = load();
  return loaded.ciphers[0] || null;
};

/** For messages we start ourselves: the reading of the key that Scaloo's own system uses. */
const getOutboundCipher = () => {
  getCipher();
  return loaded.ciphers[1] || null;
};

/** Decrypts a request with either reading of the key; `cipher` is the one to answer with. */
const openEnvelope = (envelope) => {
  getCipher();
  let failure = new Error('not configured');
  for (const cipher of loaded.ciphers) {
    try {
      return { data: cipher.decrypt(envelope), cipher };
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
};

const disabledReason = () => {
  if (!loaded) loaded = load();
  return loaded.reason;
};

const reset = () => {
  loaded = undefined;
};

module.exports = { getCipher, getOutboundCipher, openEnvelope, disabledReason, reset };
