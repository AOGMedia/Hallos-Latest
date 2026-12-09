/**
 * Platform settings: the new number / text / switch types, feature groups added
 * with register(), and that admin apps built before them see exactly what they
 * always saw.
 */
let mockRows;
let mockChanges;
let mockFailText;

jest.mock('../config/db', () => ({
  query: jest.fn(async (sql, { replacements } = {}) => {
    if (/^SELECT \* FROM platform_settings/.test(sql)) return [mockRows.map((r) => ({ ...r }))];
    if (/FROM platform_settings s LEFT JOIN/.test(sql)) return [[]];
    if (/FROM platform_setting_changes c/.test(sql)) return [mockChanges];
    if (/INSERT INTO platform_settings/.test(sql)) {
      if (mockFailText && /text_value/.test(sql)) throw new Error('column "text_value" does not exist');
      mockRows = mockRows.filter((r) => r.key !== replacements.key);
      mockRows.push({ key: replacements.key, value: replacements.value, text_value: replacements.text ?? null });
      return [[]];
    }
    if (/DELETE FROM platform_settings/.test(sql)) {
      mockRows = mockRows.filter((r) => r.key !== replacements.key);
      return [[]];
    }
    if (/INSERT INTO platform_setting_changes/.test(sql)) {
      mockChanges.unshift({ key: replacements.key, from_value: replacements.from ?? null, to_value: replacements.to ?? null, from_text: replacements.fromText ?? null, to_text: replacements.toText ?? null, note: replacements.note });
      return [[]];
    }
    throw new Error(`Unexpected SQL in test: ${sql}`);
  }),
  transaction: jest.fn(async (fn) => fn({})),
}));

const actor = { id: 'staff-1' };
let settings;

const demo = () => [
  { key: 'demo_enabled', label: 'On', type: 'switch', default: () => false },
  { key: 'demo_name', label: 'Name', type: 'text', maxLength: 10, default: () => 'Points' },
  { key: 'demo_seconds', label: 'Seconds', type: 'number', unit: 'seconds', integer: true, min: 5, max: 60, default: () => 20 },
];

beforeEach(async () => {
  mockRows = [];
  mockChanges = [];
  mockFailText = false;
  jest.resetModules();
  settings = require('../services/platformSettingsService');
  settings.register({ key: 'demo', label: 'Demo' }, demo());
  await settings.start();
});

const keysOf = (result) => result.groups.flatMap((g) => g.settings.map((s) => s.key));

describe('existing settings are unchanged', () => {
  test('an admin app that does not ask for new types sees only the original groups and settings', async () => {
    const result = await settings.list();
    expect(result.groups.map((g) => g.key)).toEqual(['courses', 'withdrawals', 'wallet', 'gifts']);
    expect(keysOf(result)).not.toContain('demo_name');
    expect(new Set(result.groups.flatMap((g) => g.settings.map((s) => s.type)))).toEqual(new Set(['money', 'percent']));
  });

  test('defaults and stored values for money and percent read as before', async () => {
    expect(settings.get('gift_host_share_percent')).toBe(80);
    mockRows = [{ key: 'gift_host_share_percent', value: '75' }, { key: 'min_topup_ngn', value: '1' /* below min: ignored */ }];
    await settings.start();
    expect(settings.get('gift_host_share_percent')).toBe(75);
    expect(settings.fraction('gift_host_share_percent')).toBe(0.75);
    expect(settings.get('min_topup_ngn')).toBe(1000);
  });

  test('a money change writes the same SQL as before (no text columns)', async () => {
    const db = require('../config/db');
    await settings.set({ key: 'min_topup_ngn', value: '2000', actor });
    const writes = db.query.mock.calls.map(([sql]) => sql).filter((sql) => /INSERT/.test(sql));
    expect(writes.every((sql) => !/text/.test(sql))).toBe(true);
    expect(settings.get('min_topup_ngn')).toBe(2000);
  });

  test('history for new-type settings is hidden from old apps, history for removed settings is kept', async () => {
    mockChanges = [
      { key: 'demo_name', from_text: 'A', to_text: 'B' },
      { key: 'gone_setting', from_value: '1', to_value: '2' },
      { key: 'min_topup_ngn', from_value: '1000', to_value: '2000' },
    ];
    const old = await settings.list();
    expect(old.changes.map((c) => c.key)).toEqual(['gone_setting', 'min_topup_ngn']);
    expect(old.changes[0]).toMatchObject({ label: 'gone_setting', type: 'money', from: 1, to: 2 });
    const all = await settings.list({ allTypes: true });
    expect(all.changes.map((c) => c.key)).toEqual(['demo_name', 'gone_setting', 'min_topup_ngn']);
    expect(all.changes[0]).toMatchObject({ type: 'text', from: 'A', to: 'B' });
  });
});

describe('new types', () => {
  test('an app that asks for all types sees the registered group with its details', async () => {
    const result = await settings.list({ allTypes: true });
    const group = result.groups.find((g) => g.key === 'demo');
    expect(group.settings).toEqual([
      expect.objectContaining({ key: 'demo_enabled', type: 'switch', value: false }),
      expect.objectContaining({ key: 'demo_name', type: 'text', maxLength: 10, value: 'Points' }),
      expect.objectContaining({ key: 'demo_seconds', type: 'number', unit: 'seconds', integer: true, min: 5, max: 60, value: 20 }),
    ]);
  });

  test('switch, text and number values save and read back', async () => {
    await settings.set({ key: 'demo_enabled', value: true, actor, allTypes: true });
    await settings.set({ key: 'demo_name', value: '  Gold   Stars ', actor, allTypes: true });
    await settings.set({ key: 'demo_seconds', value: '30', actor, allTypes: true });
    expect(mockRows).toEqual(expect.arrayContaining([
      { key: 'demo_enabled', value: 1, text_value: null },
      { key: 'demo_name', value: 0, text_value: 'Gold Stars' },
    ]));
    await settings.start(); // reload from the "database"
    expect(settings.get('demo_enabled')).toBe(true);
    expect(settings.get('demo_name')).toBe('Gold Stars');
    expect(settings.get('demo_seconds')).toBe(30);
    expect(mockChanges[1]).toMatchObject({ key: 'demo_name', from_text: 'Points', to_text: 'Gold Stars' });
  });

  test('reset goes back to the default', async () => {
    await settings.set({ key: 'demo_name', value: 'Coins', actor });
    await settings.reset({ key: 'demo_name', actor });
    expect(settings.get('demo_name')).toBe('Points');
  });

  test('if the text column could not be added, saving text says so and nothing changes', async () => {
    mockFailText = true;
    await expect(settings.set({ key: 'demo_name', value: 'Coins', actor })).rejects.toMatchObject({ status: 503 });
    expect(settings.get('demo_name')).toBe('Points');
  });

  test('a database without the text column still loads (text falls back to its default)', async () => {
    mockRows = [{ key: 'demo_name', value: '0' }, { key: 'demo_enabled', value: '1' }];
    await settings.start();
    expect(settings.get('demo_name')).toBe('Points');
    expect(settings.get('demo_enabled')).toBe(true);
  });

  test.each([
    ['demo_enabled', 'maybe', 'Choose on or off.'],
    ['demo_name', '   ', 'Enter a value.'],
    ['demo_name', 'Eleven chars', 'Use 10 characters or fewer.'],
    ['demo_seconds', 'abc', 'Enter a number.'],
    ['demo_seconds', '7.5', 'Enter a whole number.'],
    ['demo_seconds', '61', 'Choose a value between 5 and 60 seconds.'],
  ])('%s rejects %p', async (key, value, message) => {
    await expect(settings.set({ key, value, actor })).rejects.toMatchObject({ status: 400, message });
  });

  test('stored values outside the rules are ignored in favour of the default', () => {
    const { fromRow } = settings._internal;
    expect(fromRow({ type: 'switch' }, { value: '2' })).toBeUndefined();
    expect(fromRow({ type: 'text', maxLength: 3 }, { text_value: 'long' })).toBeUndefined();
    expect(fromRow({ type: 'number', min: 1, max: 5 }, { value: '9' })).toBeUndefined();
  });
});

describe('register', () => {
  const tryRegister = (group, list) => () => settings.register(group, list);

  test('refuses clashes and incomplete settings', () => {
    expect(tryRegister({ key: 'demo', label: 'Again' }, [])).toThrow(/already registered/);
    expect(tryRegister({ key: 'courses', label: 'Clash' }, [])).toThrow(/already registered/);
    expect(tryRegister({ key: 'x', label: 'X' }, [{ key: 'y_a', label: 'A', type: 'switch', default: () => false }])).toThrow(/must start with/);
    expect(tryRegister({ key: 'x', label: 'X' }, [{ key: 'x_a', label: 'A', type: 'colour', default: () => 1 }])).toThrow(/incomplete/);
    expect(tryRegister({ key: 'x', label: 'X' }, [{ key: 'x_a', label: 'A', type: 'number', default: () => 1 }])).toThrow(/min and max/);
    expect(tryRegister({ key: 'x', label: 'X' }, [{ key: 'x_a', label: 'A', type: 'text', default: () => 'a' }])).toThrow(/maxLength/);
  });

  test('a refused group adds nothing', async () => {
    expect(tryRegister({ key: 'x', label: 'X' }, [
      { key: 'x_ok', label: 'Ok', type: 'switch', default: () => false },
      { key: 'x_bad', label: 'Bad', type: 'text', default: () => 'a' },
    ])).toThrow();
    expect(() => settings.get('x_ok')).toThrow(/Unknown setting/);
    const result = await settings.list({ allTypes: true });
    expect(result.groups.map((g) => g.key)).not.toContain('x');
  });
});
