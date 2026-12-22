/**
 * Sign-up limits for shared networks (school Wi-Fi, carriers, events) and the
 * site-wide watch on sign-up code emails. No database or network needed.
 */
const { EventEmitter } = require('events');

jest.mock('../services/staffAlertService', () => ({ notify: jest.fn() }));
// The real alert list is read below; a stand-in database stops config/db connecting.
jest.mock('../config/db', () => ({ query: jest.fn() }));
const { notify } = require('../services/staffAlertService');

const { distinctEmailLimiter, MAX_NEW_EMAILS, MAX_VERIFY } = require('../middleware/signupLimits');
const watch = require('../services/signupEmailWatch');

const WINDOW_MS = 15 * 60 * 1000;

const makeLimiter = (max = 3) =>
  distinctEmailLimiter({ windowMs: WINDOW_MS, max, message: { success: false, message: 'Too many sign-up attempts.' } });

/** Runs one request through the limiter. finish(status) ends it like Express would. */
function hit(limiter, { ip = '10.0.0.1', email }) {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.set = (name, value) => { res.headers[name] = value; return res; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; res.emit('finish'); return res; };
  let passed = false;
  limiter({ ip, headers: {}, body: { email } }, res, () => { passed = true; });
  return {
    passed,
    res,
    finish: (status = 200) => { res.statusCode = status; res.emit('finish'); },
  };
}

describe('sign-up limit per network', () => {
  test('the limits suit a full room', () => {
    expect(MAX_NEW_EMAILS).toBe(200);
    expect(MAX_VERIFY).toBe(300);
  });

  test('counts different emails, then refuses with a wait time', () => {
    const limiter = makeLimiter(3);
    for (const email of ['a@x.com', 'b@x.com', 'c@x.com']) {
      const r = hit(limiter, { email });
      expect(r.passed).toBe(true);
      r.finish(200);
    }
    const fourth = hit(limiter, { email: 'd@x.com' });
    expect(fourth.passed).toBe(false);
    expect(fourth.res.statusCode).toBe(429);
    expect(fourth.res.body.message).toMatch(/Too many sign-up attempts/);
    expect(Number(fourth.res.headers['Retry-After'])).toBeGreaterThan(0);
  });

  test('the same person tapping again or resending costs nothing, even at the limit', () => {
    const limiter = makeLimiter(2);
    for (let i = 0; i < 5; i++) hit(limiter, { email: 'Ada@X.com' }).finish(200);
    hit(limiter, { email: 'b@x.com' }).finish(200);
    // Two different emails used: both can still tap again (a resend, a second Continue).
    expect(hit(limiter, { email: 'ada@x.com' }).passed).toBe(true);
    expect(hit(limiter, { email: 'b@x.com' }).passed).toBe(true);
    expect(hit(limiter, { email: 'c@x.com' }).passed).toBe(false);
  });

  test('a refused attempt gives its place back', () => {
    const limiter = makeLimiter(1);
    hit(limiter, { email: 'taken@x.com' }).finish(400); // e.g. email already in use
    hit(limiter, { email: 'typo@x.con' }).finish(400); // e.g. domain can't receive mail
    hit(limiter, { email: 'mailfail@x.com' }).finish(502); // e.g. email provider down
    const real = hit(limiter, { email: 'real@x.com' });
    expect(real.passed).toBe(true);
  });

  test('a burst sent all at once cannot slip past the limit', () => {
    const limiter = makeLimiter(3);
    // None of these has finished yet when the next arrives.
    const burst = Array.from({ length: 20 }, (_, i) => hit(limiter, { email: `bot${i}@x.com` }));
    expect(burst.filter((r) => r.passed)).toHaveLength(3);
  });

  test('each network has its own count', () => {
    const limiter = makeLimiter(1);
    hit(limiter, { ip: '10.0.0.1', email: 'a@x.com' }).finish(200);
    expect(hit(limiter, { ip: '10.0.0.1', email: 'b@x.com' }).passed).toBe(false);
    expect(hit(limiter, { ip: '10.0.0.2', email: 'b@x.com' }).passed).toBe(true);
  });

  test('a new window starts after 15 minutes', () => {
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const limiter = makeLimiter(1);
      hit(limiter, { email: 'a@x.com' }).finish(200);
      expect(hit(limiter, { email: 'b@x.com' }).passed).toBe(false);
      now.mockReturnValue(1_000_000 + WINDOW_MS + 1);
      expect(hit(limiter, { email: 'b@x.com' }).passed).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  test('a request with no email is left to the validator', () => {
    const limiter = makeLimiter(0);
    expect(hit(limiter, { email: '' }).passed).toBe(true);
  });
});

describe('site-wide watch on sign-up code emails', () => {
  const T = 5_000_000_000;
  const sendMany = (n, at) => { for (let i = 0; i < n; i++) watch.noteCodeSent(at); };

  beforeEach(() => {
    watch.reset();
    notify.mockClear();
    delete process.env.SIGNUP_CODE_ALERT_PER_HOUR;
  });

  test('a normal hour sends no alert', () => {
    sendMany(watch.DEFAULT_ALERT_PER_HOUR - 1, T);
    expect(notify).not.toHaveBeenCalled();
  });

  test('a busy hour alerts staff once, never blocks', () => {
    sendMany(watch.DEFAULT_ALERT_PER_HOUR, T);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('signup.code_surge', expect.objectContaining({
      title: `${watch.DEFAULT_ALERT_PER_HOUR} sign-up code emails in the last hour`,
    }));
    // More in the same hour: still just one alert.
    sendMany(200, T + 10 * 60 * 1000);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test('only the last hour counts', () => {
    sendMany(200, T);
    sendMany(200, T + 61 * 60 * 1000); // the first 200 have dropped out
    expect(notify).not.toHaveBeenCalled();
  });

  test('a later busy hour alerts again', () => {
    sendMany(watch.DEFAULT_ALERT_PER_HOUR, T);
    sendMany(watch.DEFAULT_ALERT_PER_HOUR, T + 2 * 60 * 60 * 1000);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  test('the level can be changed on the host', () => {
    process.env.SIGNUP_CODE_ALERT_PER_HOUR = '5';
    sendMany(5, T);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test('the alert is one staff can turn on in the admin', () => {
    const { ALERTS } = jest.requireActual('../services/staffAlertService');
    expect(ALERTS['signup.code_surge']).toMatchObject({ permission: 'security.view', path: '/security' });
  });
});
