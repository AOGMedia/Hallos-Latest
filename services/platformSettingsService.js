/**
 * Business values staff can change without a redeploy.
 *
 * Every setting has a default equal to what the code did before (environment
 * variable or hard-coded value), so nothing changes until a super admin edits
 * one. Edits are validated against sensible bounds and every change is kept
 * in a history table, alongside the staff action log.
 *
 * Reads are synchronous from an in-memory copy, refreshed by traffic at most
 * every 30 seconds (no timers) and immediately on change. If storage isn't
 * available, the defaults apply — exactly the old behaviour.
 *
 * Types:
 *   money    a price in `currency`, between min and max (2 decimals)
 *   percent  0–100 style percentage, between min and max
 *   number   a count or duration in `unit` (e.g. "seconds"); `integer` for whole numbers
 *   text     a short label, at most `maxLength` characters
 *   switch   on or off
 *
 * Feature modules add their own group with register() when they load, so the
 * settings for a feature live beside the feature.
 */
const sequelize = require('../config/db');

class SettingsError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const int = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

const TYPES = new Set(['money', 'percent', 'number', 'text', 'switch']);
const NUMERIC_TYPES = new Set(['money', 'percent', 'number']);

/** key → definition. `default` reproduces the behaviour before settings existed. */
const REGISTRY = [
  { key: 'course_price_individual_ngn', group: 'courses', label: 'Single course', type: 'money', currency: 'NGN', min: 100, max: 100000000, default: () => int(process.env.COURSE_PRICE_INDIVIDUAL_NGN, 0) || 25000 },
  { key: 'course_price_individual_usd', group: 'courses', label: 'Single course', type: 'money', currency: 'USD', min: 1, max: 100000, default: () => int(process.env.COURSE_PRICE_INDIVIDUAL_USD, 0) || 30 },
  { key: 'course_price_monthly_ngn', group: 'courses', label: 'All courses, monthly', type: 'money', currency: 'NGN', min: 100, max: 100000000, default: () => int(process.env.COURSE_PRICE_MONTHLY_NGN, 0) || 35000 },
  { key: 'course_price_monthly_usd', group: 'courses', label: 'All courses, monthly', type: 'money', currency: 'USD', min: 1, max: 100000, default: () => int(process.env.COURSE_PRICE_MONTHLY_USD, 0) || 42 },
  { key: 'course_price_yearly_ngn', group: 'courses', label: 'All courses, yearly', type: 'money', currency: 'NGN', min: 100, max: 100000000, default: () => int(process.env.COURSE_PRICE_YEARLY_NGN, 0) || 280000 },
  { key: 'course_price_yearly_usd', group: 'courses', label: 'All courses, yearly', type: 'money', currency: 'USD', min: 1, max: 100000, default: () => int(process.env.COURSE_PRICE_YEARLY_USD, 0) || 336 },
  {
    key: 'withdrawal_fee_percent', group: 'withdrawals', label: 'Hallos fee on withdrawals', type: 'percent', min: 0, max: 50,
    help: 'Taken from each creator withdrawal before gateway fees.',
    default: () => Math.round((parseFloat(process.env.PLATFORM_FEE_PERCENTAGE) || 0.1) * 10000) / 100,
  },
  { key: 'min_topup_ngn', group: 'wallet', label: 'Smallest wallet top-up', type: 'money', currency: 'NGN', min: 100, max: 1000000, default: () => 1000 },
  { key: 'min_topup_usd', group: 'wallet', label: 'Smallest wallet top-up', type: 'money', currency: 'USD', min: 1, max: 10000, default: () => 1 },
  {
    key: 'gift_host_share_percent', group: 'gifts', label: 'Host’s share of live gifts', type: 'percent', min: 0, max: 100,
    help: 'The rest is Hallos’s fee.',
    default: () => 80,
  },
];
const BY_KEY = new Map(REGISTRY.map((s) => [s.key, s]));
const GROUPS = [
  { key: 'courses', label: 'Course prices', description: 'What buyers pay for course access. Applies to new purchases.' },
  { key: 'withdrawals', label: 'Withdrawals', description: 'Applies to withdrawals requested from now on.' },
  { key: 'wallet', label: 'Wallet top-ups', description: 'Smaller top-ups are refused.' },
  { key: 'gifts', label: 'Live gifts', description: 'How gift money is split between the host and Hallos.' },
];

/**
 * Adds a feature's settings as their own group on the admin Settings page.
 * Call it when the feature's module loads (before the server starts), with
 * keys that start with the group key so they can never clash.
 */
function register(group, settings) {
  if (!group?.key || !group.label || GROUPS.some((g) => g.key === group.key)) {
    throw new Error(`[Settings] Group "${group?.key}" is missing details or already registered.`);
  }
  for (const s of settings) {
    if (!s.key?.startsWith(`${group.key}_`)) throw new Error(`[Settings] ${s.key} must start with "${group.key}_".`);
    if (BY_KEY.has(s.key)) throw new Error(`[Settings] ${s.key} is already registered.`);
    if (!TYPES.has(s.type) || !s.label || typeof s.default !== 'function') throw new Error(`[Settings] ${s.key} is incomplete.`);
    if (NUMERIC_TYPES.has(s.type) && !(Number.isFinite(s.min) && Number.isFinite(s.max) && s.min <= s.max)) {
      throw new Error(`[Settings] ${s.key} needs a min and max.`);
    }
    if (s.type === 'text' && !(s.maxLength > 0)) throw new Error(`[Settings] ${s.key} needs a maxLength.`);
  }
  GROUPS.push({ key: group.key, label: group.label, description: group.description ?? '' });
  for (const s of settings) {
    // `registered`: added by a feature module, so only admin apps that ask for all types list it.
    const def = { ...s, group: group.key, registered: true };
    REGISTRY.push(def);
    BY_KEY.set(def.key, def);
  }
}

// ---------- Values as stored and as read ----------

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** A stored row → the setting's value, or undefined if it isn't valid for that setting (then the default applies). */
function fromRow(def, row) {
  if (def.type === 'text') {
    const text = typeof row.text_value === 'string' ? row.text_value : null;
    return text && text.length <= def.maxLength && !CONTROL_CHARS.test(text) ? text : undefined;
  }
  const value = Number(row.value);
  if (!Number.isFinite(value)) return undefined;
  if (def.type === 'switch') return value === 1 ? true : value === 0 ? false : undefined;
  return value >= def.min && value <= def.max ? value : undefined;
}

/** What an admin typed → the value to store, or a SettingsError saying what's wrong. */
function parseInput(def, input) {
  if (def.type === 'switch') {
    if (input === true || input === 'true' || input === 1) return true;
    if (input === false || input === 'false' || input === 0) return false;
    throw new SettingsError(400, 'Choose on or off.');
  }
  if (def.type === 'text') {
    const text = typeof input === 'string' ? input.trim().replace(/\s+/g, ' ') : '';
    if (!text) throw new SettingsError(400, 'Enter a value.');
    if (text.length > def.maxLength) throw new SettingsError(400, `Use ${def.maxLength} characters or fewer.`);
    if (CONTROL_CHARS.test(text)) throw new SettingsError(400, 'Use plain text.');
    return text;
  }
  const number = Number(input);
  if (input === '' || input === null || !Number.isFinite(number)) throw new SettingsError(400, 'Enter a number.');
  const rounded = Math.round(number * 100) / 100;
  if (def.integer && !Number.isInteger(rounded)) throw new SettingsError(400, 'Enter a whole number.');
  if (rounded < def.min || rounded > def.max) {
    const unit = def.type === 'percent' ? '%' : def.type === 'money' ? ` ${def.currency}` : def.unit ? ` ${def.unit}` : '';
    throw new SettingsError(400, `Choose a value between ${def.min} and ${def.max}${unit}.`);
  }
  return rounded;
}

/** The two storage columns for a value: numbers (and switches as 1/0) in value, text in text_value. */
const toColumns = (def, value) =>
  def.type === 'text' ? { value: 0, text: value } : { value: def.type === 'switch' ? (value ? 1 : 0) : value, text: null };

/** A history row's stored from/to → typed values for the admin. */
function historyValue(def, number, text) {
  if (!def) return number === null ? null : Number(number);
  if (def.type === 'text') return text ?? null;
  if (number === null || number === undefined) return null;
  return def.type === 'switch' ? Number(number) === 1 : Number(number);
}

// ---------- Cache ----------

const MAX_AGE_MS = 30 * 1000;
let ready = false;
let overrides = new Map();
let loadedAt = 0;
let loading = null;

async function load() {
  // SELECT * so this keeps working on a database where the text column couldn't be added.
  const [rows] = await sequelize.query('SELECT * FROM platform_settings');
  const next = new Map();
  for (const row of rows) {
    const def = BY_KEY.get(row.key);
    if (!def) continue;
    const value = fromRow(def, row);
    if (value !== undefined) next.set(row.key, value);
  }
  overrides = next;
  loadedAt = Date.now();
}

function refreshIfStale() {
  if (!ready || loading || Date.now() - loadedAt < MAX_AGE_MS) return;
  loading = load()
    .catch((error) => console.error('[Settings] Refresh failed; keeping the last known values:', error.message))
    .finally(() => { loading = null; });
}

/** The current value of a setting. Never throws for a known key. */
function get(key) {
  const def = BY_KEY.get(key);
  if (!def) throw new Error(`Unknown setting: ${key}`);
  refreshIfStale();
  return overrides.has(key) ? overrides.get(key) : def.default();
}

/** Percent settings as a fraction (10 → 0.1). */
const fraction = (key) => get(key) / 100;

async function start() {
  await load();
  ready = true;
}

const assertReady = () => {
  if (!ready) throw new SettingsError(503, 'Settings are unavailable right now. Check the server logs.');
};

/** The types every admin app understands. Newer ones are listed only to an app that asks for them. */
const ORIGINAL_TYPES = new Set(['money', 'percent']);

/**
 * Every group and recent change for the admin Settings page. `allTypes` comes
 * from the admin app: one built before number, text and switch settings
 * existed doesn't ask, so it keeps seeing exactly what it always did.
 */
async function list({ allTypes = false } = {}) {
  assertReady();
  await load();
  // An older app sees exactly the settings it always did: the built-in money and percent ones.
  const shown = (def) => allTypes || (def && ORIGINAL_TYPES.has(def.type) && !def.registered);
  const [meta] = await sequelize.query(
    `SELECT s.key, s.updated_at, u.firstname, u.lastname FROM platform_settings s LEFT JOIN "Users" u ON u.id = s.updated_by`
  );
  const metaByKey = new Map(meta.map((m) => [m.key, m]));
  const [changes] = await sequelize.query(
    `SELECT c.*, u.firstname, u.lastname
       FROM platform_setting_changes c LEFT JOIN "Users" u ON u.id = c.changed_by
      ORDER BY c.created_at DESC LIMIT 30`
  );
  const name = (r) => [r?.firstname, r?.lastname].filter(Boolean).join(' ') || null;
  return {
    groups: GROUPS.map((group) => ({
      ...group,
      settings: REGISTRY.filter((s) => s.group === group.key && shown(s)).map((s) => ({
        key: s.key,
        label: s.label,
        help: s.help ?? null,
        type: s.type,
        currency: s.currency ?? null,
        unit: s.unit ?? null,
        integer: Boolean(s.integer),
        maxLength: s.maxLength ?? null,
        min: s.min ?? null,
        max: s.max ?? null,
        value: get(s.key),
        defaultValue: s.default(),
        isCustom: overrides.has(s.key),
        updatedAt: metaByKey.get(s.key)?.updated_at ?? null,
        updatedBy: name(metaByKey.get(s.key)),
      })),
    })).filter((group) => group.settings.length > 0),
    // A change to a setting that no longer exists is still listed, as it always was.
    changes: changes.filter((c) => !BY_KEY.get(c.key) || shown(BY_KEY.get(c.key))).map((c) => {
      const def = BY_KEY.get(c.key);
      return {
        key: c.key,
        label: def?.label ?? c.key,
        currency: def?.currency ?? null,
        unit: def?.unit ?? null,
        type: def?.type ?? 'money',
        from: historyValue(def, c.from_value, c.from_text),
        to: historyValue(def, c.to_value, c.to_text),
        note: c.note,
        by: name(c),
        at: c.created_at,
      };
    }),
  };
}

async function recordChange({ def, from, to, note, actor }, transaction) {
  const a = toColumns(def, from);
  const b = toColumns(def, to);
  const text = def.type === 'text';
  await sequelize.query(
    text
      ? `INSERT INTO platform_setting_changes (key, from_value, to_value, from_text, to_text, note, changed_by)
         VALUES (:key, NULL, NULL, :fromText, :toText, :note, :actor)`
      : `INSERT INTO platform_setting_changes (key, from_value, to_value, note, changed_by) VALUES (:key, :from, :to, :note, :actor)`,
    {
      replacements: {
        key: def.key,
        from: a.value,
        to: b.value,
        fromText: a.text,
        toText: b.text,
        note: String(note || '').trim().slice(0, 500) || null,
        actor: actor.id,
      },
      transaction,
    }
  );
}

async function set({ key, value, note, actor, allTypes = false }) {
  assertReady();
  const def = BY_KEY.get(key);
  if (!def) throw new SettingsError(404, 'Unknown setting.');
  const next = parseInput(def, value);
  const from = get(key);
  if (next === from && overrides.has(key)) return list({ allTypes });
  const { value: number, text } = toColumns(def, next);
  try {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(
        def.type === 'text'
          ? `INSERT INTO platform_settings (key, value, text_value, updated_by, updated_at) VALUES (:key, 0, :text, :actor, NOW())
             ON CONFLICT (key) DO UPDATE SET value = 0, text_value = EXCLUDED.text_value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`
          : `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES (:key, :value, :actor, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        { replacements: { key, value: number, text, actor: actor.id }, transaction }
      );
      await recordChange({ def, from, to: next, note, actor }, transaction);
    });
  } catch (error) {
    if (def.type === 'text' && /text_value|from_text|to_text/.test(error.message)) {
      console.error('[Settings] Text settings need the text columns (see utils/ensurePlatformSettings.js):', error.message);
      throw new SettingsError(503, 'This setting can’t be saved yet. Check the server logs.');
    }
    throw error;
  }
  overrides = new Map(overrides).set(key, next);
  console.log(`[Settings] ${key}: ${JSON.stringify(from)} → ${JSON.stringify(next)} by user ${actor.id}`);
  return list({ allTypes });
}

/** Back to the built-in default. */
async function reset({ key, actor, allTypes = false }) {
  assertReady();
  const def = BY_KEY.get(key);
  if (!def) throw new SettingsError(404, 'Unknown setting.');
  if (!overrides.has(key)) return list({ allTypes });
  const from = get(key);
  await sequelize.transaction(async (transaction) => {
    await sequelize.query('DELETE FROM platform_settings WHERE key = :key', { replacements: { key }, transaction });
    await recordChange({ def, from, to: def.default(), note: 'Back to default', actor }, transaction);
  });
  const next = new Map(overrides);
  next.delete(key);
  overrides = next;
  return list({ allTypes });
}

module.exports = {
  get,
  fraction,
  start,
  list,
  set,
  reset,
  register,
  SettingsError,
  isReady: () => ready,
  // For tests.
  _internal: { parseInput, fromRow, toColumns, historyValue },
};
