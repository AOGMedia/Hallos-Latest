const express = require('express');
const { getCipher, openEnvelope } = require('./cipher');
const { saveLead, leadStatus } = require('./leads');

const router = express.Router();

/**
 * Every body in and out is Scaloo's encrypted envelope. Any failure (wrong key, tampering, an old
 * message, bad fields) is a bare 400 with no explanation, as their contract says. Nothing about the
 * request or the decrypted lead is ever logged.
 */
const secure = (handler, after) => async (req, res) => {
  if (!getCipher()) return res.sendStatus(503);

  let input;
  let cipher;
  try {
    ({ data: input, cipher } = openEnvelope(req.body));
  } catch {
    return res.sendStatus(400);
  }

  let output;
  try {
    output = await handler(input);
  } catch (error) {
    if (!error.status || error.status >= 500) console.error('[Scaloo] request failed:', error.name, error.parent?.code || '');
    return res.sendStatus(error.status || 500);
  }

  res.json(cipher.encrypt(output));
  if (after) setImmediate(() => after(output));
};

router.post('/leads', secure(saveLead, (result) => {
  if (result.status === 'accepted') require('./milestones').runSoon();
}));
router.post('/leads/status', secure(leadStatus));

module.exports = router;
