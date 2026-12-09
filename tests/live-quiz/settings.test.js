/**
 * Quiz classes register their admin settings at load. Every default must pass
 * its own rules, and the feature must start switched off.
 */
jest.mock('../../config/db', () => ({ query: jest.fn(async () => [[]]), transaction: jest.fn(async (fn) => fn({})) }));

const platformSettings = require('../../services/platformSettingsService');
const liveQuizSettings = require('../../modules/liveQuiz/settings');

describe('quiz class settings', () => {
  test('are registered as their own group', () => {
    expect(liveQuizSettings.isRegistered()).toBe(true);
    expect(liveQuizSettings.DEFINITIONS.every((d) => d.key.startsWith('live_quiz_'))).toBe(true);
  });

  test.each(require('../../modules/liveQuiz/settings').DEFINITIONS.map((d) => [d.key, d]))('%s default passes its own rules', (_, def) => {
    const value = def.default();
    expect(platformSettings._internal.parseInput(def, value)).toEqual(value);
  });

  test('the feature is off until an admin turns it on', () => {
    expect(liveQuizSettings.setting('enabled')).toBe(false);
  });

  test('defaults match the agreed spec', () => {
    expect(liveQuizSettings.setting('currency_name')).toBe('Morgan Points');
    expect(liveQuizSettings.setting('registration_fee_percent')).toBe(20);
    expect(liveQuizSettings.setting('gift_host_share_percent')).toBe(80);
  });

  test('min/max pairs are consistent', () => {
    const v = (name) => liveQuizSettings.setting(name);
    expect(v('entry_price_min')).toBeLessThanOrEqual(v('entry_price_max'));
    expect(v('questions_min')).toBeLessThanOrEqual(v('questions_max'));
    expect(v('question_seconds_min')).toBeLessThanOrEqual(v('question_seconds_default'));
    expect(v('question_seconds_default')).toBeLessThanOrEqual(v('question_seconds_max'));
  });
});
