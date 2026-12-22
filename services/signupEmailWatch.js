/**
 * Watches how many sign-up code emails the whole site sends, and alerts staff
 * when an hour is unusually busy. An alarm, never a block: real people are
 * never stopped by it. The per-IP and per-email limits do the blocking.
 *
 * A sudden surge usually means someone is using the sign-up form to send email
 * to lots of addresses (which costs sending allowance and email reputation),
 * or a big real rush, for example an event; either way staff should know.
 *
 * Counted per minute for the last hour, in this server's memory. Never throws.
 */
// Loaded only when an alert goes out (it brings in the database).
const notify = (key, details) => require('./staffAlertService').notify(key, details);

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DEFAULT_ALERT_PER_HOUR = 300;

/** Optional override on the host: SIGNUP_CODE_ALERT_PER_HOUR. */
const alertLevel = () => {
  const n = parseInt(process.env.SIGNUP_CODE_ALERT_PER_HOUR, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_ALERT_PER_HOUR;
};

const minutes = new Map(); // minute number -> codes sent in that minute
let lastAlertAt = 0;

const countLastHour = (now) => {
  const oldest = Math.floor((now - HOUR_MS) / MINUTE_MS);
  let total = 0;
  for (const [minute, count] of minutes) {
    if (minute <= oldest) minutes.delete(minute);
    else total += count;
  }
  return total;
};

/** Call once for each sign-up code email we try to send. */
function noteCodeSent(now = Date.now()) {
  try {
    const minute = Math.floor(now / MINUTE_MS);
    minutes.set(minute, (minutes.get(minute) || 0) + 1);
    const total = countLastHour(now);
    const level = alertLevel();
    if (total < level || now - lastAlertAt < HOUR_MS) return;

    lastAlertAt = now;
    console.warn(`[Signup] ${total} sign-up code emails in the last hour (alert level ${level})`);
    notify('signup.code_surge', {
      title: `${total} sign-up code emails in the last hour`,
      lines: [
        `That's more than usual: the alert level is ${level} an hour.`,
        'If you expected a rush of new sign-ups (an event, a campaign), there is nothing to do.',
        'If not, someone may be using the sign-up form to send emails. Each email address is still limited to 5 codes an hour, and each network to 200 different emails every 15 minutes.',
      ],
    });
  } catch (error) {
    console.warn('[Signup] Email watch failed:', error.message);
  }
}

/** For tests. */
function reset() {
  minutes.clear();
  lastAlertAt = 0;
}

module.exports = { noteCodeSent, reset, DEFAULT_ALERT_PER_HOUR };
