jest.mock('../config/db', () => ({ transaction: jest.fn((run) => run({})) }));
jest.mock('../models/ChutaCoinTransaction', () => ({}));
jest.mock('../models/UserQuizStats', () => ({}));

const mockDebit = jest.fn().mockResolvedValue({});
jest.mock('../services/multiCurrencyWalletService', () =>
  jest.fn().mockImplementation(() => ({ debitWallet: mockDebit }))
);

const wallet = require('../services/quizWalletService');

const RATE = 1400;
const NAIRA_PER_MP = RATE / 100;

describe('buying Morgan Points', () => {
  const savedRate = process.env.CURRENCY_CONVERSION_RATE_NGN_TO_USD;

  beforeEach(() => {
    process.env.CURRENCY_CONVERSION_RATE_NGN_TO_USD = String(RATE);
    mockDebit.mockClear();
    jest.spyOn(wallet, 'lockUserWallet').mockResolvedValue();
    jest
      .spyOn(wallet, 'recordTransaction')
      .mockImplementation(async (userId, type, amount) => ({ id: 'tx', balanceAfter: amount }));
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(() => {
    if (savedRate === undefined) delete process.env.CURRENCY_CONVERSION_RATE_NGN_TO_USD;
    else process.env.CURRENCY_CONVERSION_RATE_NGN_TO_USD = savedRate;
  });

  it('gives exactly what was paid for, for every whole amount in naira', async () => {
    const wrong = [];
    for (let mp = 1; mp <= 10000; mp++) {
      const { chutaAmount } = await wallet.purchaseCurrency(1, mp * NAIRA_PER_MP, 'NGN');
      if (chutaAmount !== mp) wrong.push([mp, chutaAmount]);
    }
    expect(wrong).toEqual([]);
  });

  it('gives exactly what was paid for in dollars and cents', () => {
    const wrong = [];
    for (let cents = 1; cents <= 100000; cents++) {
      if (wallet.usdToChuta(cents / 100) !== cents) wrong.push(cents);
    }
    expect(wrong).toEqual([]);
  });

  it('never gives a point that was not fully paid for', async () => {
    for (const mp of [100, 113, 357, 5000, 100000]) {
      const { chutaAmount } = await wallet.purchaseCurrency(1, mp * NAIRA_PER_MP - 0.01, 'NGN');
      expect(chutaAmount).toBe(mp - 1);
    }
  });

  it('still takes the exact amount from the Hallos wallet', async () => {
    await wallet.purchaseCurrency(7, 1582, 'NGN');
    expect(mockDebit).toHaveBeenCalledTimes(1);
    expect(mockDebit.mock.calls[0][0]).toMatchObject({ userId: 7, currency: 'NGN', amount: 1582 });
  });
});
