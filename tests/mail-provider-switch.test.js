jest.mock('axios');
jest.mock('nodemailer');
jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../models/EmailCampaign', () => ({ findOne: jest.fn(), findByPk: jest.fn() }));
jest.mock('../services/emailCampaignService', () => ({}));
jest.mock('../services/emailTrackingService', () => ({ isTrackingEnabled: () => false, markCampaignTracked: jest.fn() }));

const ENV_KEYS = [
  'MAIL_PROVIDER', 'BREVO_API_KEY', 'SMTP_HOURLY_LIMIT', 'SMTP_FROM_ADDRESS', 'EMAIL_USER', 'EMAIL_HOST',
  'EMAIL_FROM_ADDRESS', 'EMAIL_FROM_NAME', 'EMAIL_REPLY_TO', 'EMAIL_CAMPAIGN_DELAY_MS'
];
const savedEnv = {};

let axios;
let nodemailer;
let sequelize;
let EmailCampaign;
let smtpSend;

const setUp = () => {
  jest.resetModules();
  axios = require('axios');
  nodemailer = require('nodemailer');
  sequelize = require('../config/db');
  EmailCampaign = require('../models/EmailCampaign');
  smtpSend = jest.fn().mockResolvedValue({ messageId: '<1@hallos.net>', accepted: ['u@x.com'], rejected: [] });
  nodemailer.createTransport.mockReturnValue({ sendMail: smtpSend, verify: jest.fn().mockResolvedValue(true) });
  sequelize.query.mockReset().mockResolvedValue([[{ n: 0 }]]);
};

beforeEach(() => {
  ENV_KEYS.forEach((key) => {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  });
  process.env.BREVO_API_KEY = 'brevo-key';
  process.env.EMAIL_USER = 'support@hallos.net';
  process.env.EMAIL_FROM_ADDRESS = 'news@hallos.net';
  setUp();
});

afterEach(() => {
  jest.useRealTimers();
  ENV_KEYS.forEach((key) => {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  });
});

const mail = { from: '"hallos Team" <news@hallos.net>', to: 'u@x.com', subject: 's', html: '<p>x</p>' };

describe('MAIL_PROVIDER switch', () => {
  it.each([
    ['smtp', 'smtp'],
    ['SMTP', 'smtp'],
    [' "smtp" ', 'smtp'],
    ['brevo', 'brevo'],
    ['', 'brevo'],
    ['smpt', 'brevo']
  ])('MAIL_PROVIDER=%j with a Brevo key configured sends via %s', (value, expected) => {
    process.env.MAIL_PROVIDER = value;
    expect(require('../services/mailTransport').provider()).toBe(expected);
  });

  it('routes the same message to SMTP or Brevo purely from the environment', async () => {
    const transport = require('../services/mailTransport');
    axios.post.mockResolvedValue({ status: 201, data: { messageId: '<b>' } });

    process.env.MAIL_PROVIDER = 'smtp';
    await transport.sendMail(mail);
    expect(smtpSend).toHaveBeenCalledTimes(1);
    expect(axios.post).not.toHaveBeenCalled();

    process.env.MAIL_PROVIDER = 'brevo';
    await transport.sendMail(mail);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(smtpSend).toHaveBeenCalledTimes(1);
  });

  it('SMTP sends From the logged-in mailbox, keeping the display name and the default Reply-To', async () => {
    process.env.MAIL_PROVIDER = 'smtp';
    process.env.EMAIL_REPLY_TO = 'help@hallos.net';
    await require('../services/mailTransport').sendMail(mail);
    expect(smtpSend.mock.calls[0][0]).toMatchObject({
      from: { name: 'hallos Team', address: 'support@hallos.net' },
      replyTo: 'help@hallos.net'
    });
  });

  it('has an hourly limit only on SMTP (480 unless configured)', () => {
    const transport = require('../services/mailTransport');
    process.env.MAIL_PROVIDER = 'brevo';
    expect(transport.hourlyLimit()).toBeNull();
    process.env.MAIL_PROVIDER = 'smtp';
    expect(transport.hourlyLimit()).toBe(480);
    process.env.SMTP_HOURLY_LIMIT = '200';
    expect(transport.hourlyLimit()).toBe(200);
  });

  it('logs every SMTP send towards the hourly count, and never logs Brevo sends', async () => {
    const transport = require('../services/mailTransport');
    axios.post.mockResolvedValue({ status: 201, data: { messageId: '<b>' } });
    process.env.MAIL_PROVIDER = 'brevo';
    await transport.sendMail(mail);
    expect(sequelize.query).not.toHaveBeenCalled();
    process.env.MAIL_PROVIDER = 'smtp';
    await transport.sendMail(mail);
    expect(sequelize.query.mock.calls[0][0]).toMatch(/INSERT INTO smtp_send_log/);
  });

  it('an unreadable or unwritable send log never breaks sending and still counts this process', async () => {
    process.env.MAIL_PROVIDER = 'smtp';
    sequelize.query.mockRejectedValue(new Error('relation does not exist'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(require('../services/mailTransport').sendMail(mail)).resolves.toMatchObject({ messageId: '<1@hallos.net>' });
    await expect(require('../services/smtpUsage').sentLastHour()).resolves.toBe(1);
    warn.mockRestore();
  });
});

describe('boot-time status log', () => {
  let log;
  let warn;
  let error;
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    error = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => [log, warn, error].forEach((spy) => spy.mockRestore()));

  const lines = (spy) => spy.mock.calls.map((c) => c.join(' ')).join('\n');

  it('names the provider and flags a mistyped MAIL_PROVIDER', async () => {
    process.env.MAIL_PROVIDER = 'smpt';
    axios.get.mockResolvedValue({ data: { plan: [{ creditsType: 'sendLimit', credits: 100 }] } });
    await require('../services/mailTransport').logStatus();
    expect(lines(warn)).toMatch(/MAIL_PROVIDER="smpt" is not recognised/);
    expect(lines(log)).toMatch(/Provider: brevo/);
    expect(lines(warn)).not.toMatch(/no send credits/);
  });

  it('warns when Brevo has run out of send credits', async () => {
    axios.get.mockResolvedValue({ data: { plan: [{ creditsType: 'sendLimit', credits: 0 }] } });
    await require('../services/mailTransport').logStatus();
    expect(lines(warn)).toMatch(/no send credits left/);
  });

  it('reports a failed SMTP connection without throwing', async () => {
    process.env.MAIL_PROVIDER = 'smtp';
    nodemailer.createTransport.mockReturnValue({ verify: jest.fn().mockRejectedValue(new Error('Connection timeout')) });
    await expect(require('../services/mailTransport').logStatus()).resolves.toBeUndefined();
    expect(lines(log)).toMatch(/Provider: smtp.*480\/hour/);
    expect(lines(error)).toMatch(/smtp connection check failed: Connection timeout/);
  });
});

describe('SMTP error handling in the campaign worker', () => {
  const classify = (fields) => {
    const { classifyError } = require('../services/emailCampaignWorker');
    return classifyError(Object.assign(new Error(fields.response || 'x'), { provider: 'smtp' }, fields));
  };

  it.each([
    ['hourly limit', { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 450, response: '450 4.7.1 sending limit exceeded' }, 'rate_limit'],
    ['too many messages', { code: 'EMESSAGE', command: 'DATA', responseCode: 554, response: '554 Too many messages, slow down' }, 'rate_limit'],
    ['too many connections', { code: 'ECONNECTION', responseCode: 421, response: '421 try later' }, 'rate_limit'],
    ['bad password', { code: 'EAUTH', command: 'AUTH PLAIN', responseCode: 535, response: '535 authentication failed' }, 'outage'],
    ['blocked port', { code: 'ETIMEDOUT', command: 'CONN' }, 'outage'],
    ['sender not owned', { code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 553, response: '553 Sender address rejected: not owned by user' }, 'outage'],
    ['flagged as spam', { code: 'EMESSAGE', command: 'DATA', responseCode: 554, response: '554 5.7.1 message rejected as spam' }, 'outage'],
    ['unknown recipient', { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550, response: '550 5.1.1 user unknown' }, 'permanent'],
    ['recipient mailbox full', { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 552, response: '552 5.2.2 mailbox full, quota exceeded' }, 'permanent'],
    ['recipient temporarily over quota', { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 452, response: '452 4.2.2 over quota' }, 'transient'],
    ['temporary failure', { code: 'EMESSAGE', command: 'DATA', responseCode: 451, response: '451 local error' }, 'transient']
  ])('%s -> %s', (_label, fields, expected) => {
    expect(classify(fields)).toBe(expected);
  });
});

describe('campaign worker pacing', () => {
  const recipients = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, email: `u${i}@x.com`, attempts: 0 }));

  const run = async ({ sentThisHour = 0, available = 20 } = {}) => {
    const claimed = [];
    const sentAt = [];
    sequelize.query.mockImplementation(async (sql, options) => {
      if (/SUM\(recipients\)/.test(sql)) return [[{ n: sentThisHour }]];
      if (/RETURNING id, email/.test(sql)) {
        claimed.push(options.replacements.size);
        return [recipients(Math.min(options.replacements.size, available))];
      }
      return [[]];
    });
    EmailCampaign.findOne.mockResolvedValue({ id: 'c1', subject: 's', bodyHtml: '<p>hi</p>' });
    EmailCampaign.findByPk.mockResolvedValue({ status: 'sending' });
    smtpSend.mockImplementation(async () => {
      sentAt.push(Date.now());
      return { messageId: '<m>', accepted: ['u@x.com'], rejected: [] };
    });
    axios.post.mockImplementation(async () => {
      sentAt.push(Date.now());
      return { status: 201, data: { messageId: '<b>' } };
    });

    jest.useFakeTimers();
    const done = require('../services/emailCampaignWorker').tick();
    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    await done;
    return { claimed, sentAt };
  };

  it('on SMTP spaces sends 7.5s apart (480/hour) and keeps each batch within two minutes', async () => {
    process.env.MAIL_PROVIDER = 'smtp';
    const { claimed, sentAt } = await run();
    expect(claimed).toEqual([16]);
    expect(sentAt).toHaveLength(16);
    const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(7500);
  });

  it('on SMTP claims only what is left in the hour', async () => {
    process.env.MAIL_PROVIDER = 'smtp';
    const { claimed } = await run({ sentThisHour: 477 });
    expect(claimed).toEqual([3]);
  });

  it('on SMTP sends nothing once the hourly limit is used up', async () => {
    process.env.MAIL_PROVIDER = 'smtp';
    const { claimed, sentAt } = await run({ sentThisHour: 480 });
    expect(claimed).toEqual([]);
    expect(sentAt).toEqual([]);
  });

  it('on Brevo ignores the SMTP count and keeps the full batch and short delay', async () => {
    process.env.MAIL_PROVIDER = 'brevo';
    const { claimed, sentAt } = await run({ sentThisHour: 10000 });
    expect(claimed).toEqual([20]);
    expect(sentAt).toHaveLength(20);
    expect(sentAt[19] - sentAt[0]).toBeLessThan(5000);
  });
});
