const crypto = require('crypto');

const KEY = Buffer.from(process.env.SECRET_KEY, 'base64');
const MAX_AGE_MS = 5 * 60 * 1000;

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const plaintext = JSON.stringify({ ...obj, ts: Date.now() });
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    ciphertext: ct.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

function decrypt({ iv, ciphertext, tag }) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  const data = JSON.parse(plaintext);
  if (typeof data.ts !== 'number' || Math.abs(Date.now() - data.ts) > MAX_AGE_MS) {
    throw new Error('Expired');
  }
  return data;
}

module.exports = { encrypt, decrypt };
