/**
 * Turns what Scaloo sends into one lead record. Their form sends a list of labelled answers
 * ({ label: "Full Name", value: "Amaka Okafor" }); the older quickstart sends flat fields. Both are
 * read, and the labels are matched loosely so a campaign can word its questions differently.
 */
const bad = (message) => Object.assign(new Error(message), { status: 400 });

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EXACT = {
  email: ['email', 'email address', 'e mail', 'mail', 'your email'],
  phone: ['phone', 'phone number', 'whatsapp', 'whatsapp number', 'whatsapp phone number', 'mobile', 'mobile number', 'phone no', 'contact number', 'telephone'],
  firstName: ['first name', 'firstname', 'given name'],
  lastName: ['last name', 'surname', 'family name'],
  fullName: ['full name', 'name', 'your name', 'full names', 'names'],
  businessType: ['business type', 'type of business', 'what do you do', 'niche', 'business category'],
  city: ['city', 'town'],
  state: ['state', 'state of residence']
};

const LOOSE = [
  ['email', /e ?mail/],
  ['phone', /whatsapp|phone|mobile|telephone/],
  ['firstName', /first name/],
  ['lastName', /last name|surname/],
  ['businessType', /business type|type of business|niche/],
  ['city', /\bcity\b|\btown\b/],
  ['state', /\bstate\b/]
];

/** "Name" questions are the person's, unless they ask for a business, brand or similar name. */
const NOT_A_PERSON = /business|company|brand|course|school|product|store|shop/;

const LIMITS = { fullName: 200, firstName: 100, businessType: 200, city: 100, state: 100 };

const plain = (value) => {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(plain).filter(Boolean).join(', ');
  if (typeof value === 'object') return '';
  return String(value).trim();
};

const normalizeLabel = (label) => String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const fieldFor = (label) => {
  const text = normalizeLabel(label);
  if (!text) return null;
  for (const [field, names] of Object.entries(EXACT)) if (names.includes(text)) return field;
  for (const [field, pattern] of LOOSE) if (pattern.test(text)) return field;
  if (/\bname\b/.test(text) && !NOT_A_PERSON.test(text)) return 'fullName';
  return null;
};

function toE164(raw) {
  const trimmed = String(raw).trim();
  if (/^\+\d{8,15}$/.test(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+') && /^\d{8,15}$/.test(digits)) return `+${digits}`;
  if (/^0\d{10}$/.test(digits)) return `+234${digits.slice(1)}`;
  if (/^234\d{10}$/.test(digits)) return `+${digits}`;
  if (/^[789]\d{9}$/.test(digits)) return `+234${digits}`;
  throw bad('invalid phone number');
}

const normalizeEmail = (raw) => String(raw).trim().toLowerCase();

const parseDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** The lead to store, or a 400 when it has no usable lead_id. Never rejects a lead for a missing or odd answer. */
function extractLead(input) {
  if (!input || typeof input !== 'object') throw bad('invalid lead');
  if (input.type !== undefined && input.type !== 'lead') throw bad('not a lead');

  const leadId = plain(input.lead_id);
  const slCid = plain(input.sl_cid);
  if (!leadId || leadId.length > 64) throw bad('invalid lead_id');
  // Scaloo sends sl_cid: null on leads it has no attribution id for (their test leads, for one).
  if (slCid.length > 64) throw bad('invalid sl_cid');

  const found = {
    fullName: plain(input.full_name),
    firstName: plain(input.first_name),
    lastName: plain(input.last_name),
    email: plain(input.email),
    phone: plain(input.whatsapp_number || input.phone_number),
    businessType: plain(input.business_type),
    city: plain(input.city),
    state: plain(input.state)
  };

  const answers = Array.isArray(input.answers) ? input.answers.filter((a) => a && typeof a === 'object') : [];
  for (const answer of answers) {
    const field = fieldFor(answer.label);
    const value = plain(answer.value);
    if (field && value && !found[field]) found[field] = value;
  }

  let email = found.email && EMAIL.test(normalizeEmail(found.email)) ? normalizeEmail(found.email) : null;
  if (!email) {
    const anywhere = answers.map((a) => plain(a.value)).find((v) => EMAIL.test(v));
    email = anywhere ? normalizeEmail(anywhere) : null;
  }

  let phone = null;
  if (found.phone) {
    try {
      phone = toE164(found.phone);
    } catch {
      phone = null;
    }
  }

  const fullName = found.fullName || [found.firstName, found.lastName].filter(Boolean).join(' ');
  const firstName = found.firstName || fullName.split(/\s+/)[0] || '';

  return {
    leadId,
    slCid,
    campaignId: plain(input.campaign_id).slice(0, 64) || null,
    cycleId: plain(input.cycle_id).slice(0, 64) || null,
    submittedAt: parseDate(input.submitted_at),
    fullName: fullName.slice(0, LIMITS.fullName) || null,
    firstName: firstName.slice(0, LIMITS.firstName) || null,
    whatsappNumber: phone,
    email: email ? email.slice(0, 255) : null,
    businessType: found.businessType.slice(0, LIMITS.businessType) || null,
    city: found.city.slice(0, LIMITS.city) || null,
    state: found.state.slice(0, LIMITS.state) || null,
    answers: answers.map((a) => ({ field_id: a.field_id ?? null, label: plain(a.label).slice(0, 200), value: plain(a.value).slice(0, 1000) }))
  };
}

module.exports = { extractLead, toE164, normalizeEmail, fieldFor, bad };
