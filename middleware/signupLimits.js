const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');

/**
 * Per-IP limits for the email-code sign-up endpoints, on top of the general
 * /auth limiter. (Each pending sign-up also has its own limits: 60 s between
 * codes, 5 codes an hour, 5 wrong guesses per code; see signupVerificationService.)
 *
 * Many people often share one IP: school or office Wi-Fi, mobile carriers, a room
 * at an event. So sending codes is limited by how many DIFFERENT emails one IP
 * signs up in a window, not by taps:
 *  - the same person tapping Continue again, or tapping Resend, costs nothing;
 *  - an attempt that is refused (email already in use, invalid address, mail
 *    failure) gives its place back;
 *  - a place is taken the moment a request arrives, so a burst of requests sent
 *    at once can't slip past the limit.
 * Counts live in this server's memory, like express-rate-limit's default store.
 */
const byIp = (req) => ipKeyGenerator(req.ip || req.headers['x-forwarded-for']?.split(',')[0].trim() || '127.0.0.1');

const WINDOW_MS = 15 * 60 * 1000;
/** Different emails one IP can start sign-ups for per window (a full lecture hall). */
const MAX_NEW_EMAILS = 200;
/** Code checks per IP per window (each person needs one or a few). */
const MAX_VERIFY = 300;
const SWEEP_EVERY_MS = 60 * 1000;

function distinctEmailLimiter({ windowMs, max, message }) {
  const byKey = new Map(); // ip -> { start, emails: Set }
  let lastSweep = Date.now();

  const sweep = (now) => {
    if (now - lastSweep < SWEEP_EVERY_MS) return;
    lastSweep = now;
    for (const [key, entry] of byKey) if (now - entry.start >= windowMs) byKey.delete(key);
  };

  const limiter = (req, res, next) => {
    const now = Date.now();
    sweep(now);
    const key = byIp(req);
    const email = String(req.body?.email || '').trim().toLowerCase();

    let entry = byKey.get(key);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, emails: new Set() };
      byKey.set(key, entry);
    }

    // Missing email: the validator answers 400; nothing to count.
    if (!email) return next();
    // Someone already counted in this window (a second tap, a resend): free.
    if (entry.emails.has(email)) return next();

    if (entry.emails.size >= max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000))));
      return res.status(429).json(message);
    }

    // Take the place now; give it back if the attempt is refused.
    entry.emails.add(email);
    res.on('finish', () => {
      if (res.statusCode >= 400) entry.emails.delete(email);
    });
    return next();
  };

  /** For tests. */
  limiter.reset = () => byKey.clear();
  return limiter;
}

const signupCodeLimiter = distinctEmailLimiter({
  windowMs: WINDOW_MS,
  max: MAX_NEW_EMAILS,
  message: { success: false, message: 'Too many sign-up attempts. Please try again in a few minutes.' }
});

const signupVerifyLimiter = rateLimit({
  windowMs: WINDOW_MS,
  max: MAX_VERIFY,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: byIp,
  message: { success: false, message: 'Too many attempts. Please try again in a few minutes.' }
});

module.exports = { signupCodeLimiter, signupVerifyLimiter, distinctEmailLimiter, MAX_NEW_EMAILS, MAX_VERIFY };
