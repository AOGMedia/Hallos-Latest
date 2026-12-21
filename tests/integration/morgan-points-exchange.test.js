/**
 * Buying and withdrawing Morgan Points move money between two wallets. Both
 * sides change together or not at all, whichever step fails.
 */
const { query, makeUser, closeDb } = require('./helpers/client');
const { config } = require('./helpers/config');

Object.assign(process.env, {
  DB_HOST: config.db.host,
  DB_PORT: String(config.db.port),
  DB_USER: config.db.user,
  DB_PASS: config.db.password,
  DB_NAME: config.db.name,
  CURRENCY_CONVERSION_RATE_NGN_TO_USD: '1400',
});
const sequelize = require('../../config/db');
require('../../models/WalletAccount');
const ChutaCoinTransaction = require('../../models/ChutaCoinTransaction');
const wallet = require('../../services/quizWalletService');

jest.setTimeout(60000);

const naira = async (id) => Number((await query("SELECT balance_available FROM wallet_accounts WHERE user_id = $1 AND currency = 'NGN'", [id])).rows[0].balance_available) / 100;
async function buyer(amount) {
  const u = await makeUser({ firstname: 'Buyer' });
  await query(
    `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, 'NGN', $2, 0, NOW(), NOW())`, [u.id, amount * 100]);
  return u;
}

afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await sequelize.close();
  await closeDb();
});

it('buying moves both sides', async () => {
  const u = await buyer(20000);
  const before = await wallet.getBalance(u.id);
  await wallet.purchaseCurrency(u.id, 14000, 'NGN');
  expect([await naira(u.id), (await wallet.getBalance(u.id)) - before]).toEqual([6000, 1000]);
});

it('a purchase that fails halfway takes nothing', async () => {
  const u = await buyer(20000);
  jest.spyOn(ChutaCoinTransaction, 'create').mockRejectedValue(new Error('the server went down'));
  await expect(wallet.purchaseCurrency(u.id, 14000, 'NGN')).rejects.toThrow('went down');
  expect(await naira(u.id)).toBe(20000);
});

it('a withdrawal that fails halfway pays nothing out', async () => {
  const u = await buyer(0);
  await wallet.recordTransaction(u.id, 'admin_adjustment', 3000, {});
  const before = await wallet.getBalance(u.id);
  const create = jest.spyOn(ChutaCoinTransaction, 'create').mockRejectedValue(new Error('the server went down'));
  await expect(wallet.withdrawFunds(u.id, 2000, 'NGN')).rejects.toThrow('went down');
  create.mockRestore();
  expect([await naira(u.id), await wallet.getBalance(u.id)]).toEqual([0, before]);
  await wallet.withdrawFunds(u.id, 2000, 'NGN');
  expect([await naira(u.id), await wallet.getBalance(u.id)]).toEqual([25200, before - 2000]);
});

it('buying and withdrawing at the same moment both go through', async () => {
  const u = await buyer(100000);
  await wallet.recordTransaction(u.id, 'admin_adjustment', 9000, {});
  const before = await wallet.getBalance(u.id);
  await Promise.all([1, 2, 3].flatMap(() => [wallet.purchaseCurrency(u.id, 14000, 'NGN'), wallet.withdrawFunds(u.id, 1000, 'NGN')]));
  expect([await naira(u.id), await wallet.getBalance(u.id)]).toEqual([100000 - 42000 + 3 * 12600, before]);
});
