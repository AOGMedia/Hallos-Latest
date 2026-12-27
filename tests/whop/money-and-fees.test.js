jest.mock('../../services/platformSettingsService', () => {
  const values = {};
  return {
    register: jest.fn(),
    get: (key) => values[key],
    __set: (key, value) => {
      values[key] = value;
    },
    __clear: () => Object.keys(values).forEach((k) => delete values[k]),
  };
});

const settings = require('../../services/platformSettingsService');
const { majorToMinor, minorToMajor, readMoney, toMinor } = require('../../modules/whop/money');
const { buyerFee, rates } = require('../../modules/whop/fees');

describe('Whop money conversions', () => {
  test('major units to minor units, exactly', () => {
    expect(majorToMinor('10.00')).toBe(1000);
    expect(majorToMinor('1234.5')).toBe(123450);
    expect(majorToMinor('0.1')).toBe(10);
    expect(majorToMinor(19.99)).toBe(1999);
    expect(majorToMinor('19.995')).toBe(2000);
    expect(majorToMinor('19.994')).toBe(1999);
    expect(majorToMinor('7')).toBe(700);
    expect(majorToMinor('-3.25')).toBe(-325);
    expect(majorToMinor('abc')).toBeNull();
    expect(majorToMinor(null)).toBeNull();
  });

  test('minor units to Whop’s major units', () => {
    expect(minorToMajor(123450)).toBe(1234.5);
    expect(minorToMajor(1)).toBe(0.01);
    expect(minorToMajor(1999)).toBe(19.99);
  });

  test('reads every shape Whop uses for money', () => {
    expect(readMoney({ amount: '50.00', currency: 'usd', decimals: 2 })).toBe(5000);
    expect(readMoney('12345.67', 'NGN')).toBe(1234567);
    expect(readMoney(99.5, 'USD')).toBe(9950);
    expect(readMoney(undefined, 'USD')).toBeNull();
  });

  test('float sums that drift in JavaScript stay exact', () => {
    expect(toMinor(0.1 + 0.2, 'USD')).toBe(30);
    expect(toMinor(1234.565, 'NGN')).toBe(123457);
  });
});

describe('Buyer-paid Whop fee', () => {
  beforeEach(() => settings.__clear());

  test('is grossed up so the full price is left after Whop’s cut', () => {
    // ₦10,000 at 3.9% + ₦500: total = ceil((1,000,000 + 50,000) / 0.961) kobo.
    const fee = buyerFee(1000000, 'NGN');
    expect(fee.totalMinor).toBe(Math.ceil((1000000 + 50000) / 0.961));
    expect(fee.feeMinor).toBe(fee.totalMinor - 1000000);
    // What Whop keeps from the total never eats into the price.
    const whopTakes = Math.round(fee.totalMinor * 0.039) + 50000;
    expect(fee.totalMinor - whopTakes).toBeGreaterThanOrEqual(1000000 - 1);
  });

  test('dollar defaults: 4.2% + $0.30', () => {
    const fee = buyerFee(1000, 'USD');
    expect(fee.percent).toBe(4.2);
    expect(fee.fixedMinor).toBe(30);
    expect(fee.totalMinor).toBe(Math.ceil((1000 + 30) * 10000 / (10000 - 420)));
  });

  test('nothing is added when switched off, for free items, or for unknown currencies', () => {
    settings.__set('whop_buyer_fee_enabled', false);
    expect(buyerFee(500000, 'NGN')).toMatchObject({ feeMinor: 0, totalMinor: 500000 });
    settings.__set('whop_buyer_fee_enabled', true);
    expect(buyerFee(0, 'NGN')).toMatchObject({ feeMinor: 0, totalMinor: 0 });
    expect(buyerFee(1000, 'EUR')).toMatchObject({ feeMinor: 0, totalMinor: 1000 });
  });

  test('follows the admin settings', () => {
    settings.__set('whop_buyer_fee_percent_ngn', 0);
    settings.__set('whop_buyer_fee_fixed_ngn', 0);
    expect(buyerFee(250000, 'NGN')).toMatchObject({ feeMinor: 0, totalMinor: 250000 });
    settings.__set('whop_buyer_fee_percent_ngn', 5);
    settings.__set('whop_buyer_fee_fixed_ngn', 100);
    expect(rates('NGN')).toEqual({ percent: 5, fixedMinor: 10000 });
    expect(buyerFee(100000, 'NGN').totalMinor).toBe(Math.ceil((100000 + 10000) / 0.95));
  });

  test('always rounds up to a whole kobo', () => {
    for (const price of [1, 99, 12345, 777777]) {
      const fee = buyerFee(price, 'NGN');
      expect(Number.isInteger(fee.totalMinor)).toBe(true);
      expect(fee.totalMinor).toBeGreaterThan(price);
    }
  });
});
