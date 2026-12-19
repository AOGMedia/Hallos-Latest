const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

jest.mock('../config/db', () => ({ query: jest.fn() }));

const sequelize = require('../config/db');

const TEST_KEY = crypto.randomBytes(32).toString('base64');
process.env.SCALOO_SECRET_KEY = TEST_KEY;

const cipherModule = require('../modules/scaloo/cipher');
const { extractLead, toE164, fieldFor } = require('../modules/scaloo/leadFields');
const { saveLead, leadStatus } = require('../modules/scaloo/leads');
const router = require('../modules/scaloo/routes');

const SAMPLE = {
  type: 'lead',
  lead_id: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
  sl_cid: 'c3d9a104-e8b2-4d22-8d77-991f82b71234',
  campaign_id: '76061a3c-535d-4f11-9a74-9844f23b7bcf',
  cycle_id: 'e5530426-ff01-443b-85fa-80e9a59d9c22',
  submitted_at: '2026-12-17T20:25:00.000Z',
  answers: [
    { field_id: '4a71d882-aaaa', label: 'Full Name', value: 'Amaka Okafor' },
    { field_id: '1b88e109-bbbb', label: 'Phone Number', value: '+2348012345678' }
  ],
  ts: 1797539220000
};

const app = express();
app.use(express.json());
app.use('/v1', router);

const seal = (body) => cipherModule.getCipher().encrypt(body);
const open = (envelope) => cipherModule.getCipher().decrypt(envelope);

beforeEach(() => {
  sequelize.query.mockReset();
  process.env.SCALOO_SECRET_KEY = TEST_KEY;
  cipherModule.reset();
});

describe('key handling', () => {
  it('loads Scaloo\'s helper without leaving SECRET_KEY behind', () => {
    delete process.env.SECRET_KEY;
    expect(cipherModule.getCipher()).not.toBeNull();
    expect(process.env.SECRET_KEY).toBeUndefined();
  });

  it('restores a SECRET_KEY that something else set', () => {
    process.env.SECRET_KEY = 'someone-elses';
    cipherModule.reset();
    cipherModule.getCipher();
    expect(process.env.SECRET_KEY).toBe('someone-elses');
    delete process.env.SECRET_KEY;
  });

  it('is switched off, not crashing, when the key is missing or the wrong size', () => {
    delete process.env.SCALOO_SECRET_KEY;
    cipherModule.reset();
    expect(cipherModule.getCipher()).toBeNull();
    expect(cipherModule.disabledReason()).toMatch(/not set/);

    process.env.SCALOO_SECRET_KEY = Buffer.from('too short').toString('base64');
    cipherModule.reset();
    expect(cipherModule.getCipher()).toBeNull();
    expect(cipherModule.disabledReason()).toMatch(/32 bytes/);
  });

  it('round-trips, rejects tampering and rejects old messages', () => {
    const cipher = cipherModule.getCipher();
    expect(cipher.decrypt(cipher.encrypt({ lead_id: 'TEST' })).lead_id).toBe('TEST');

    const envelope = cipher.encrypt({ lead_id: 'TEST' });
    const bytes = Buffer.from(envelope.ciphertext, 'base64');
    bytes[0] ^= 1;
    expect(() => cipher.decrypt({ ...envelope, ciphertext: bytes.toString('base64') })).toThrow();

    const real = Date.now;
    const sealed = cipher.encrypt({ lead_id: 'TEST' });
    Date.now = () => real() + 6 * 60 * 1000;
    try {
      expect(() => cipher.decrypt(sealed)).toThrow('Expired');
    } finally {
      Date.now = real;
    }
  });
});

describe('reading a lead', () => {
  it('reads the agreed sample', () => {
    const lead = extractLead(SAMPLE);
    expect(lead).toMatchObject({
      leadId: SAMPLE.lead_id,
      slCid: SAMPLE.sl_cid,
      campaignId: SAMPLE.campaign_id,
      cycleId: SAMPLE.cycle_id,
      fullName: 'Amaka Okafor',
      firstName: 'Amaka',
      whatsappNumber: '+2348012345678',
      email: null
    });
    expect(lead.submittedAt.toISOString()).toBe('2026-12-17T20:25:00.000Z');
    expect(lead.answers).toHaveLength(2);
  });

  it('reads the flat fields from the quickstart', () => {
    const lead = extractLead({
      lead_id: '01JXYZ', sl_cid: 'x', first_name: 'Ada', whatsapp_number: '08031234567',
      email: ' Ada@Example.com ', business_type: 'Online educator', city: 'Port Harcourt', state: 'Rivers'
    });
    expect(lead).toMatchObject({
      firstName: 'Ada', whatsappNumber: '+2348031234567', email: 'ada@example.com',
      businessType: 'Online educator', city: 'Port Harcourt', state: 'Rivers'
    });
  });

  it('finds fields whatever the question is worded as', () => {
    const lead = extractLead({
      lead_id: 'a', sl_cid: 'b',
      answers: [
        { label: 'Your Email Address', value: 'Tolu@Gmail.com' },
        { label: 'WhatsApp number (with country code)', value: '234 803 123 4567' },
        { label: 'Business name', value: 'Tolu Bakes' },
        { label: 'First name', value: 'Tolu' },
        { label: 'Surname', value: 'Bello' },
        { label: 'City you operate in', value: 'Lagos' },
        { label: 'State', value: 'Lagos' },
        { label: 'What type of business do you run?', value: 'Baking' }
      ]
    });
    expect(lead).toMatchObject({
      email: 'tolu@gmail.com', whatsappNumber: '+2348031234567', fullName: 'Tolu Bello',
      firstName: 'Tolu', city: 'Lagos', state: 'Lagos'
    });
    expect(fieldFor('Business name')).toBeNull();
  });

  it('falls back to any answer that looks like an email', () => {
    const lead = extractLead({ lead_id: 'a', sl_cid: 'b', answers: [{ label: 'Reach me on', value: 'me@site.org' }] });
    expect(lead.email).toBe('me@site.org');
  });

  it('keeps a lead whose phone or email is unusable, but never one without ids', () => {
    const lead = extractLead({ lead_id: 'a', sl_cid: 'b', answers: [{ label: 'Phone', value: 'call me' }, { label: 'Email', value: 'nope' }] });
    expect(lead.whatsappNumber).toBeNull();
    expect(lead.email).toBeNull();
    expect(() => extractLead({ sl_cid: 'b' })).toThrow('invalid lead_id');
    expect(extractLead({ lead_id: 'a', sl_cid: null }).slCid).toBe('');
    expect(() => extractLead({ lead_id: 'a', sl_cid: 'x'.repeat(65) })).toThrow('invalid sl_cid');
    expect(() => extractLead({ type: 'status', lead_id: 'a', sl_cid: 'b' })).toThrow('not a lead');
  });

  it('normalises Nigerian and international numbers', () => {
    expect(toE164('0803 123 4567')).toBe('+2348031234567');
    expect(toE164('2348031234567')).toBe('+2348031234567');
    expect(toE164('8031234567')).toBe('+2348031234567');
    expect(toE164('+44 7700 900123')).toBe('+447700900123');
    expect(() => toE164('12345')).toThrow('invalid phone number');
  });
});

describe('POST /v1/leads', () => {
  const send = (body, path = '/v1/leads') => request(app).post(path).send(body);

  it('stores a new lead and answers with an encrypted "accepted"', async () => {
    sequelize.query.mockResolvedValueOnce([[{ lead_id: SAMPLE.lead_id }], {}]);
    const res = await send(seal(SAMPLE));
    expect(res.status).toBe(200);
    expect(open(res.body)).toMatchObject({ lead_id: SAMPLE.lead_id, status: 'accepted' });
    const [sql, options] = sequelize.query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(lead_id\) DO NOTHING/);
    expect(options.replacements).toMatchObject({ leadId: SAMPLE.lead_id, fullName: 'Amaka Okafor', whatsappNumber: '+2348012345678' });
  });

  it('answers "duplicate" for a lead it already holds', async () => {
    sequelize.query.mockResolvedValueOnce([[], {}]);
    const res = await send(seal(SAMPLE));
    expect(res.status).toBe(200);
    expect(open(res.body).status).toBe('duplicate');
  });

  it('answers a bare 400 to a tampered, stale, missing or wrongly keyed message', async () => {
    const envelope = seal(SAMPLE);
    const bytes = Buffer.from(envelope.ciphertext, 'base64');
    bytes[0] ^= 1;
    const tampered = await send({ ...envelope, ciphertext: bytes.toString('base64') });
    expect(tampered.status).toBe(400);
    expect(tampered.text).toBe('Bad Request');

    expect((await send({})).status).toBe(400);
    expect((await send({ iv: 'x', ciphertext: 'y', tag: 'z' })).status).toBe(400);

    const stranger = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', stranger, iv);
    const ct = Buffer.concat([c.update(JSON.stringify({ ...SAMPLE, ts: Date.now() })), c.final()]);
    const wrongKey = await send({ iv: iv.toString('base64'), ciphertext: ct.toString('base64'), tag: c.getAuthTag().toString('base64') });
    expect(wrongKey.status).toBe(400);
    expect(sequelize.query).not.toHaveBeenCalled();
  });

  it('answers 400 for a lead with no id, without touching the database', async () => {
    const res = await send(seal({ ...SAMPLE, lead_id: undefined }));
    expect(res.status).toBe(400);
    expect(sequelize.query).not.toHaveBeenCalled();
  });

  it('answers 500 (and logs no lead data) when the database fails', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    sequelize.query.mockRejectedValueOnce(Object.assign(new Error('boom amaka@example.com'), { parent: { code: '08006' } }));
    const res = await send(seal(SAMPLE));
    expect(res.status).toBe(500);
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/amaka|Okafor|2348012345678/i);
    spy.mockRestore();
  });

  it('answers 503 while no key is configured', async () => {
    const envelope = seal(SAMPLE);
    delete process.env.SCALOO_SECRET_KEY;
    cipherModule.reset();
    expect((await send(envelope)).status).toBe(503);
  });
});

describe('a sender that keys on the SHA-256 of the key text', () => {
  const hashedKey = () => crypto.createHash('sha256').update(TEST_KEY).digest();
  const theirSeal = (body) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', hashedKey(), iv);
    const ct = Buffer.concat([c.update(JSON.stringify({ ...body, ts: Date.now() })), c.final()]);
    return { iv: iv.toString('base64'), ciphertext: ct.toString('base64'), tag: c.getAuthTag().toString('base64') };
  };
  const theirOpen = ({ iv, ciphertext, tag }) => {
    const d = crypto.createDecipheriv('aes-256-gcm', hashedKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(ciphertext, 'base64')), d.final()]).toString());
  };

  it('is accepted, with a null sl_cid, and can read the reply', async () => {
    sequelize.query.mockResolvedValueOnce([[{ lead_id: SAMPLE.lead_id }], {}]);
    const res = await request(app).post('/v1/leads').send(theirSeal({ ...SAMPLE, sl_cid: null, test: true }));
    expect(res.status).toBe(200);
    expect(theirOpen(res.body)).toMatchObject({ lead_id: SAMPLE.lead_id, status: 'accepted' });
    expect(sequelize.query.mock.calls[0][1].replacements.slCid).toBe('');
  });

  it('gets sl_cid back as null from the status query', async () => {
    sequelize.query.mockResolvedValueOnce([{ lead_id: 'A', sl_cid: '' }]).mockResolvedValueOnce([]);
    const res = await request(app).post('/v1/leads/status').send(theirSeal({ lead_ids: ['A'] }));
    expect(theirOpen(res.body).results).toEqual([{ lead_id: 'A', found: true, sl_cid: null, events: [] }]);
  });
});

describe('POST /v1/leads/status', () => {
  const ask = (ids) => request(app).post('/v1/leads/status').send(seal({ lead_ids: ids }));

  it('returns milestones for known leads and found:false for unknown ones, in order', async () => {
    sequelize.query
      .mockResolvedValueOnce([{ lead_id: 'A', sl_cid: 'cid-A' }])
      .mockResolvedValueOnce([
        { id: '1', lead_id: 'A', event_name: 'creator_signed_up', happened_at: '2026-12-15T10:05:00.000Z', proof_ref: '48213', amount: null, currency: null },
        { id: '3', lead_id: 'A', event_name: 'payment_collected', happened_at: '2026-12-16T12:00:00.000Z', proof_ref: 'PSK_abc', amount: '1500000', currency: 'NGN' }
      ]);
    const res = await ask(['B', 'A']);
    expect(res.status).toBe(200);
    expect(open(res.body).results).toEqual([
      { lead_id: 'B', found: false },
      {
        lead_id: 'A', found: true, sl_cid: 'cid-A',
        events: [
          { event_id: '1', type: 'creator_signed_up', occurred_at: '2026-12-15T10:05:00.000Z', proof_ref: '48213' },
          { event_id: '3', type: 'payment_collected', occurred_at: '2026-12-16T12:00:00.000Z', proof_ref: 'PSK_abc', value: 1500000, currency: 'NGN' }
        ]
      }
    ]);
  });

  it('refuses an empty list, more than 500 ids, or non-text ids', async () => {
    expect((await ask([])).status).toBe(400);
    expect((await ask(Array.from({ length: 501 }, (_, i) => `id${i}`))).status).toBe(400);
    expect((await ask([1, 2])).status).toBe(400);
    expect((await request(app).post('/v1/leads/status').send(seal({}))).status).toBe(400);
    expect(sequelize.query).not.toHaveBeenCalled();
  });

  it('accepts exactly 500 ids', async () => {
    sequelize.query.mockResolvedValue([]);
    const res = await ask(Array.from({ length: 500 }, (_, i) => `id${i}`));
    expect(res.status).toBe(200);
    expect(open(res.body).results).toHaveLength(500);
  });
});

describe('direct use', () => {
  it('saveLead and leadStatus reject bad input with a 400 error', async () => {
    await expect(saveLead(null)).rejects.toMatchObject({ status: 400 });
    await expect(leadStatus({})).rejects.toMatchObject({ status: 400 });
  });
});
