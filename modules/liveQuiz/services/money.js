const { v4: uuidv4 } = require('uuid');
const { QueryTypes } = require('sequelize');
const sequelize = require('../../../config/db');
const WalletAccount = require('../../../models/WalletAccount');
const WalletTransaction = require('../../../models/WalletTransaction');

/**
 * Reward money held for a quiz class. When staff approve a quiz, the rewards
 * (in points, at the point value of the day) leave the host's main wallet and
 * wait in live_quiz_escrow until the quiz is paid out or called off.
 *
 * Always called inside the caller's transaction, after the caller has locked
 * the episode row, so the same quiz can never be held or released twice. The
 * wallet row is locked too, and the balance is checked under that lock.
 * Every movement writes a wallet history row (financial_transactions), the same
 * way gifts do, so the host sees it in their wallet.
 */
const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });

async function lockedWallet(userId, currency, transaction) {
  await WalletAccount.findOrCreate({
    where: { user_id: userId, currency },
    defaults: { user_id: userId, currency, balance_available: 0, balance_pending: 0 },
    transaction,
  });
  return WalletAccount.findOne({ where: { user_id: userId, currency }, lock: transaction.LOCK.UPDATE, transaction });
}

const history = (wallet, { type, amount, currency, reference, description, metadata }, transaction) =>
  WalletTransaction.create(
    {
      wallet_account_id: wallet.id,
      transaction_type: type,
      amount,
      currency,
      reference,
      description,
      metadata,
      status: 'completed',
      idempotency_key: uuidv4(),
      created_at: new Date(),
      completed_at: new Date(),
    },
    { transaction }
  );

/** The episode's live hold, if any (locked). */
async function currentHold(episodeId, transaction) {
  const [row] = await select(
    "SELECT * FROM live_quiz_escrow WHERE episode_id = :episodeId AND kind = 'reward_hold' AND status = 'held' FOR UPDATE",
    { episodeId },
    transaction
  );
  return row ?? null;
}

/**
 * Takes `amountMinor` from the host's wallet into the hold.
 * Returns { held: true, escrowId } or { held: false, balanceMinor, shortfallMinor }.
 */
async function hold({ episodeId, userId, currency, points, minorPerPoint, amountMinor, title }, transaction) {
  if (!(amountMinor > 0)) return { held: true, escrowId: null };
  const existing = await currentHold(episodeId, transaction);
  if (existing) return { held: true, escrowId: existing.id };

  const wallet = await lockedWallet(userId, currency, transaction);
  const balance = Number(wallet.balance_available);
  if (balance < amountMinor) return { held: false, balanceMinor: balance, shortfallMinor: amountMinor - balance };

  const escrowId = uuidv4();
  const reference = `LQHOLD-${escrowId}`;
  await wallet.update({ balance_available: balance - amountMinor }, { transaction });
  await history(
    wallet,
    {
      type: 'transfer_out',
      amount: amountMinor,
      currency,
      reference,
      description: `Quiz rewards held: ${String(title).slice(0, 120)}`,
      metadata: { kind: 'live_quiz_reward_hold', episodeId, escrowId, points, minorPerPoint },
    },
    transaction
  );
  await sequelize.query(
    `INSERT INTO live_quiz_escrow (id, episode_id, user_id, kind, amount_minor, currency, points, minor_per_point, status, hold_reference)
     VALUES (:escrowId, :episodeId, :userId, 'reward_hold', :amountMinor, :currency, :points, :minorPerPoint, 'held', :reference)`,
    { replacements: { escrowId, episodeId, userId, amountMinor, currency, points, minorPerPoint, reference }, transaction }
  );
  return { held: true, escrowId };
}

/**
 * Gives the held rewards back to the host's wallet (quiz changed, cancelled or
 * rejected). Returns the released amount in minor units, or 0 if nothing was held.
 */
async function release(episodeId, { reason, title }, transaction) {
  const escrow = await currentHold(episodeId, transaction);
  if (!escrow) return 0;
  const amount = Number(escrow.amount_minor);
  const wallet = await lockedWallet(escrow.user_id, escrow.currency, transaction);
  const reference = `LQREL-${escrow.id}`;
  await wallet.update({ balance_available: Number(wallet.balance_available) + amount }, { transaction });
  await history(
    wallet,
    {
      type: 'transfer_in',
      amount,
      currency: escrow.currency,
      reference,
      description: `Quiz rewards returned: ${String(title).slice(0, 120)}`,
      metadata: { kind: 'live_quiz_reward_release', episodeId, escrowId: escrow.id, reason },
    },
    transaction
  );
  await sequelize.query(
    "UPDATE live_quiz_escrow SET status = 'released', release_reference = :reference, settled_at = NOW() WHERE id = :id",
    { replacements: { id: escrow.id, reference }, transaction }
  );
  return amount;
}

/**
 * Takes `amountMinor` from a wallet (wallet row locked, balance checked under the
 * lock). Returns { ok: true } or { ok: false, balanceMinor, shortfallMinor }.
 */
async function debit({ userId, currency, amountMinor, reference, description, metadata }, transaction) {
  const wallet = await lockedWallet(userId, currency, transaction);
  const balance = Number(wallet.balance_available);
  if (balance < amountMinor) return { ok: false, balanceMinor: balance, shortfallMinor: amountMinor - balance };
  await wallet.update({ balance_available: balance - amountMinor }, { transaction });
  await history(wallet, { type: 'transfer_out', amount: amountMinor, currency, reference, description: String(description).slice(0, 250), metadata }, transaction);
  return { ok: true };
}

/** Puts `amountMinor` into a wallet (wallet row locked). */
async function credit({ userId, currency, amountMinor, reference, description, metadata }, transaction) {
  const wallet = await lockedWallet(userId, currency, transaction);
  await wallet.update({ balance_available: Number(wallet.balance_available) + amountMinor }, { transaction });
  await history(wallet, { type: 'transfer_in', amount: amountMinor, currency, reference, description: String(description).slice(0, 250), metadata }, transaction);
}

/** The current hold for display (not locked), or null. */
async function holdOf(episodeId) {
  const [row] = await select(
    "SELECT id, amount_minor, currency, points, created_at FROM live_quiz_escrow WHERE episode_id = :episodeId AND kind = 'reward_hold' AND status = 'held'",
    { episodeId }
  );
  return row ? { amount: Number(row.amount_minor) / 100, currency: row.currency, points: Number(row.points), heldAt: row.created_at } : null;
}

/** The host's available balance in a currency, in major units. */
async function balanceOf(userId, currency) {
  const wallet = await WalletAccount.findOne({ where: { user_id: userId, currency }, attributes: ['balance_available'] });
  return wallet ? Number(wallet.balance_available) / 100 : 0;
}

/** Marks the hold paid out (caller holds its lock). `reference`: the leftover's ledger ref, if any. */
const markPaid = (escrowId, reference, transaction) =>
  sequelize.query("UPDATE live_quiz_escrow SET status = 'paid', release_reference = :reference, settled_at = NOW() WHERE id = :escrowId AND status = 'held'", {
    replacements: { escrowId, reference: reference ?? null },
    transaction,
  });

module.exports = { hold, release, holdOf, balanceOf, debit, credit, currentHold, markPaid };
