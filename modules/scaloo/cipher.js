/**
 * Loads Scaloo's crypto-helper.js, which must stay exactly as they supplied it. That file reads its key
 * from SECRET_KEY the moment it loads (and throws if it is missing), so the key is handed over only for
 * that instant: Hallos keeps it as SCALOO_SECRET_KEY, and a missing or wrong key disables the connector
 * instead of stopping the whole server from starting.
 */
const path = require('path');

const HELPER = path.join(__dirname, 'crypto-helper.js');
let loaded;

const readKey = () => String(process.env.SCALOO_SECRET_KEY || '').trim().replace(/^["']|["']$/g, '');

const load = () => {
  const key = readKey();
  if (!key) return { cipher: null, reason: 'SCALOO_SECRET_KEY is not set' };
  if (Buffer.from(key, 'base64').length !== 32) return { cipher: null, reason: 'SCALOO_SECRET_KEY is not base64 for exactly 32 bytes' };

  const previous = process.env.SECRET_KEY;
  process.env.SECRET_KEY = key;
  try {
    delete require.cache[HELPER];
    return { cipher: require(HELPER), reason: null };
  } finally {
    if (previous === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = previous;
  }
};

/** { encrypt, decrypt }, or null while the connector is not configured. */
const getCipher = () => {
  if (!loaded) loaded = load();
  return loaded.cipher;
};

const disabledReason = () => {
  if (!loaded) loaded = load();
  return loaded.reason;
};

const reset = () => {
  loaded = undefined;
};

module.exports = { getCipher, disabledReason, reset };
