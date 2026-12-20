const crypto = require('crypto');

jest.mock('../config/db', () => ({ query: jest.fn() }));

const sequelize = require('../config/db');

const TEST_KEY = crypto.randomBytes(32).toString('base64');
process.env.SCALOO_SECRET_KEY = TEST_KEY;

const cipherModule = require('../modules/scaloo/cipher');
const { pushOnce, DEFAULT_URL } = require('../modules/scaloo/push');

/** Reads a request the way Scaloo's system would: keyed on the SHA-256 of the key text. */
const theirOpen = ({ iv, ciphertext, tag }) => {
  const decipher = crypto.createDecipheriv('aes-256-gcm', crypto.createHash('sha256').update(TEST_KEY).digest(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString());
};

const row = (id, leadId, event, extra = {}) => ({
  id: String(id), lead_id: leadId, sl_cid: 'cid-1', event_name: event,
  happened_at: '2026-12-19T12:30:00.000Z', proof_ref: `ref-${id}`, amount: null, currency: null, ...extra
});

/** Answers as their endpoint does: a status for every event it was sent. */
const reply = (options, status = 'recorded') => ({
  ok: true,
  status: 200,
  json: async () => {
    const { lead_id: leadId, events } = theirOpen(JSON.parse(options.body));
    return { ok: true, results: [{ lead_id: leadId, status: 'accepted', events: events.map((e) => ({ event_id: e.event_id, status })) }] };
  }
});

let rows;
const marked = (column) => sequelize.query.mock.calls.filter(([sql]) => sql.includes(`SET ${column}`)).map(([, o]) => o.replacements.ids);

beforeEach(() => {
  process.env.SCALOO_SECRET_KEY = TEST_KEY;
  cipherModule.reset();
  rows = [];
  sequelize.query.mockReset();
  sequelize.query.mockImplementation(async (sql) => (sql.includes('SELECT') ? rows : []));
  global.fetch = jest.fn(async (url, options) => reply(options));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it('sends one sealed request per lead and marks the events sent', async () => {
  rows = [
    row(1, 'lead-a', 'creator_signed_up'),
    row(2, 'lead-a', 'payment_collected', { amount: '500000', currency: 'NGN' }),
    row(3, 'lead-b', 'course_created', { sl_cid: '' })
  ];

  expect(await pushOnce()).toBe(3);

  expect(global.fetch).toHaveBeenCalledTimes(2);
  const [url, options] = global.fetch.mock.calls[0];
  expect(url).toBe(DEFAULT_URL);
  expect(Object.keys(JSON.parse(options.body)).sort()).toEqual(['ciphertext', 'iv', 'tag']);
  expect(theirOpen(JSON.parse(options.body))).toEqual({
    lead_id: 'lead-a',
    sl_cid: 'cid-1',
    events: [
      { event_id: '1', type: 'creator_signed_up', occurred_at: '2026-12-19T12:30:00.000Z', proof_ref: 'ref-1' },
      { event_id: '2', type: 'payment_collected', occurred_at: '2026-12-19T12:30:00.000Z', proof_ref: 'ref-2', value: 500000, currency: 'NGN' }
    ],
    ts: expect.any(Number)
  });
  expect(theirOpen(JSON.parse(global.fetch.mock.calls[1][1].body)).sl_cid).toBeNull();
  expect(marked('sent_at')).toEqual([['1', '2'], ['3']]);
});

it('leaves refused and unreachable events unsent for the next pass', async () => {
  rows = [row(1, 'lead-a', 'creator_signed_up'), row(2, 'lead-b', 'creator_signed_up'), row(3, 'lead-c', 'creator_signed_up')];
  global.fetch
    .mockResolvedValueOnce({ ok: false, status: 400 })
    .mockRejectedValueOnce(Object.assign(new Error('slow'), { name: 'TimeoutError' }))
    .mockImplementationOnce(async (url, options) => reply(options, 'duplicate'));

  expect(await pushOnce()).toBe(1);
  expect(marked('sent_at')).toEqual([['3']]);
  expect(marked('send_attempted_at')).toEqual([['1'], ['2'], ['3']]);
});

it('keeps a milestone unsent when a 200 reply does not confirm it', async () => {
  rows = [row(1, 'lead-a', 'creator_signed_up'), row(2, 'lead-a', 'course_created'), row(3, 'lead-b', 'creator_signed_up')];
  global.fetch
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true, results: [{ events: [{ event_id: '1', status: 'recorded' }, { event_id: '2', status: 'rejected' }] }] }) })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } });

  expect(await pushOnce()).toBe(1);
  expect(marked('sent_at')).toEqual([['1']]);
});

it('stops after five failures in a row', async () => {
  rows = Array.from({ length: 8 }, (_, i) => row(i + 1, `lead-${i}`, 'creator_signed_up'));
  global.fetch.mockResolvedValue({ ok: false, status: 503 });

  expect(await pushOnce()).toBe(0);
  expect(global.fetch).toHaveBeenCalledTimes(5);
});

it('names the site beside the sealed message once SCALOO_SITE is set', async () => {
  process.env.SCALOO_SITE = ' example-site ';
  rows = [row(1, 'lead-a', 'creator_signed_up')];

  await pushOnce();

  const body = JSON.parse(global.fetch.mock.calls[0][1].body);
  delete process.env.SCALOO_SITE;
  expect(Object.keys(body)).toEqual(['site', 'iv', 'ciphertext', 'tag']);
  expect(body.site).toBe('example-site');
  expect(theirOpen(body).lead_id).toBe('lead-a');
});

it('sends nothing without a key', async () => {
  delete process.env.SCALOO_SECRET_KEY;
  cipherModule.reset();
  rows = [row(1, 'lead-a', 'creator_signed_up')];

  expect(await pushOnce()).toBe(0);
  expect(global.fetch).not.toHaveBeenCalled();
});
