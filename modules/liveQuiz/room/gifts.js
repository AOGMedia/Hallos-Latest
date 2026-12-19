const { v4: uuidv4 } = require('uuid');
const sequelize = require('../../../config/db');
const { LiveQuizError } = require('../errors');
const { setting } = require('../settings');
const { minorPerPoint } = require('../limits');
const rules = require('../rules/gifts');
const money = require('../services/money');
const store = require('../services/store');
const data = require('./data');
const events = require('./events');
const { actorIn } = require('./people');

/**
 * Gifts in the quiz room. The sender pays from their main wallet (the quiz's
 * currency first, then the other), the host's share is credited at once, and
 * both movements have a wallet history row. One transaction; wallets are locked
 * sender first, then host. A retried tap (same idempotency key) is answered
 * with the first gift and charges nothing.
 */

const catalogueIn = (currency) =>
  rules.QUIZ_GIFTS.map((g) => ({
    code: g.code,
    name: g.name,
    emoji: g.emoji,
    animation: g.animation,
    points: g.points,
    prices: { NGN: rules.priceMinor(g, minorPerPoint('NGN')) / 100, USD: rules.priceMinor(g, minorPerPoint('USD')) / 100 },
    currency,
  }));

async function balancesOf(userId) {
  const [ngn, usd] = await Promise.all([money.balanceOf(userId, 'NGN'), money.balanceOf(userId, 'USD')]);
  return { NGN: ngn, USD: usd };
}

async function receivedBy(episodeId) {
  const rows = await store.select(
    'SELECT currency, COUNT(*)::int AS count, COALESCE(SUM(host_share_minor), 0) AS amount FROM live_quiz_gifts WHERE episode_id = :episodeId AND recipient_id IS NULL GROUP BY currency',
    { episodeId }
  );
  return rows.map((r) => ({ currency: r.currency, count: r.count, amount: Number(r.amount) / 100 }));
}

async function catalogue(user, episodeId) {
  store.assertReady();
  const { row, role } = await actorIn(episodeId, user);
  return {
    gifts: catalogueIn(row.currency),
    currency: row.currency,
    balances: await balancesOf(user.id),
    pointsName: setting('currency_name'),
    pointsShort: setting('currency_short'),
    canGift: role !== 'host',
    ...(role === 'host'
      ? {
          received: await receivedBy(row.id),
          // Gifting players: while live and after the end.
          canGiftPlayers: GIFT_PLAYERS_WHEN.includes(row.status),
          playerSharePercent: Number(setting('gift_host_share_percent')),
          customMinPoints: rules.CUSTOM_MIN_POINTS,
          customMaxPoints: Number(setting('host_gift_max_points')),
          given: await givenBy(row.id),
        }
      : {}),
  };
}

/** What the host has gifted each player in this quiz, in points. */
async function givenBy(episodeId) {
  const rows = await store.select(
    'SELECT recipient_id, COUNT(*)::int AS count, COALESCE(SUM(points), 0) AS points FROM live_quiz_gifts WHERE episode_id = :episodeId AND recipient_id IS NOT NULL GROUP BY recipient_id',
    { episodeId }
  );
  return rows.map((r) => ({ userId: r.recipient_id, count: r.count, points: Number(r.points) }));
}

const describe = (g) => ({
  id: g.id,
  code: g.gift_code,
  points: Number(g.points),
  amount: Number(g.amount_minor) / 100,
  currency: g.currency,
  sentAt: g.created_at,
  ...(g.recipient_id ? { to: g.recipient_id, received: Number(g.host_share_minor) / 100 } : {}),
});

/** When the host can gift players: during the quiz and on the results after it. */
const GIFT_PLAYERS_WHEN = ['live', 'ended'];

async function findExisting(senderId, key) {
  const [row] = await store.select('SELECT * FROM live_quiz_gifts WHERE sender_id = :senderId AND idempotency_key = :key', { senderId, key });
  return row ?? null;
}

async function send(user, episodeId, body) {
  if (body?.to !== undefined && body?.to !== null) return sendToPlayer(user, episodeId, body);
  store.assertReady();
  const gift = rules.giftByCode(body?.code);
  if (!gift) throw new LiveQuizError(400, 'Choose a gift.', { field: 'code' });
  const key = rules.cleanKey(body?.idempotencyKey);
  if (!key) throw new LiveQuizError(400, 'Please try again.', { field: 'idempotencyKey' });

  const earlier = await findExisting(user.id, key);
  if (earlier) return { gift: describe(earlier), replay: true, balances: await balancesOf(user.id) };

  const { row, role } = await actorIn(episodeId, user);
  if (row.status !== 'live') throw new LiveQuizError(409, 'Gifts can be sent while the quiz is live.');
  if (role === 'host') throw new LiveQuizError(409, 'You can’t send yourself a gift.');

  const share = setting('gift_host_share_percent');
  let saved;
  try {
    saved = await sequelize.transaction(async (transaction) => {
      const id = uuidv4();
      let paid = null;
      const short = {};
      for (const currency of rules.payOrder(row.currency)) {
        const rate = minorPerPoint(currency);
        const amountMinor = rules.priceMinor(gift, rate);
        const result = await money.debit(
          {
            userId: user.id,
            currency,
            amountMinor,
            reference: `LQGIFT-${id}`,
            description: `Gift (${gift.name}) in quiz: ${row.title}`,
            metadata: { kind: 'live_quiz_gift', episodeId: row.id, giftId: id, code: gift.code, points: gift.points },
          },
          transaction
        );
        if (result.ok) {
          paid = { currency, rate, amountMinor };
          break;
        }
        short[currency] = { price: amountMinor / 100, balance: result.balanceMinor / 100 };
      }
      if (!paid) {
        throw new LiveQuizError(402, 'Not enough in your wallet for this gift. Top up to send it.', { details: { gift: gift.code, wallets: short } });
      }
      const hostShare = rules.hostShareMinor(paid.amountMinor, share);
      if (hostShare > 0) {
        await money.credit(
          {
            userId: row.host_id,
            currency: paid.currency,
            amountMinor: hostShare,
            reference: `LQGIFTH-${id}`,
            description: `Gift (${gift.name}) received in quiz: ${row.title}`,
            metadata: { kind: 'live_quiz_gift_received', episodeId: row.id, giftId: id, senderId: user.id },
          },
          transaction
        );
      }
      const [inserted] = await store.select(
        `INSERT INTO live_quiz_gifts (id, episode_id, sender_id, host_id, gift_code, points, amount_minor, currency, minor_per_point, host_share_minor, idempotency_key)
         VALUES (:id, :episodeId, :senderId, :hostId, :code, :points, :amountMinor, :currency, :rate, :hostShare, :key) RETURNING *`,
        { id, episodeId: row.id, senderId: user.id, hostId: row.host_id, code: gift.code, points: gift.points, amountMinor: paid.amountMinor, currency: paid.currency, rate: paid.rate, hostShare, key },
        transaction
      );
      return inserted;
    });
  } catch (error) {
    // Two taps raced with the same key: the other one won; answer with it.
    if (error?.name === 'SequelizeUniqueConstraintError' || error?.parent?.code === '23505') {
      const winner = await findExisting(user.id, key);
      if (winner) return { gift: describe(winner), replay: true, balances: await balancesOf(user.id) };
    }
    throw error;
  }

  const sender = await data.person(user.id);
  events.emit(row.id, 'gift', { giftId: saved.id, code: gift.code, from: { id: user.id, name: sender.name } });
  return { gift: describe(saved), replay: false, balances: await balancesOf(user.id) };
}

/**
 * The host gifts a player (a contestant of this quiz): a gift from the list or
 * their own amount of points. The host pays from their wallet like any gift;
 * the player gets the same share a host gets of gifts (admin setting), the rest
 * is Hallos's fee. Same safety as gifts to the host: one transaction, payer
 * locked first, a retried tap answered with the first gift.
 */
async function sendToPlayer(user, episodeId, body) {
  store.assertReady();
  const toId = Number(body.to);
  if (!Number.isInteger(toId) || toId <= 0) throw new LiveQuizError(400, 'Choose who to gift.', { field: 'to' });
  const key = rules.cleanKey(body?.idempotencyKey);
  if (!key) throw new LiveQuizError(400, 'Please try again.', { field: 'idempotencyKey' });

  const earlier = await findExisting(user.id, key);
  if (earlier) return { gift: describe(earlier), replay: true, balances: await balancesOf(user.id) };

  const { row, role } = await actorIn(episodeId, user);
  if (role !== 'host') throw new LiveQuizError(403, 'Only the host can gift players.');
  if (!GIFT_PLAYERS_WHEN.includes(row.status)) throw new LiveQuizError(409, 'You can gift players while the quiz is live and after it ends.');
  if (toId === user.id) throw new LiveQuizError(409, 'You can’t send yourself a gift.');

  let gift;
  if (body.code === rules.CUSTOM_CODE) {
    const max = Number(setting('host_gift_max_points'));
    const points = rules.cleanPoints(body.points, max);
    if (points === null) {
      throw new LiveQuizError(400, `Enter an amount from ${rules.CUSTOM_MIN_POINTS} to ${max.toLocaleString('en-US')} ${setting('currency_short')}.`, { field: 'points' });
    }
    gift = { code: rules.CUSTOM_CODE, name: `${points} ${setting('currency_short')}`, points };
  } else {
    gift = rules.giftByCode(body.code);
    if (!gift) throw new LiveQuizError(400, 'Choose a gift.', { field: 'code' });
  }

  const [registration, member] = await Promise.all([data.registrationOf(row.id, toId), data.memberOf(row.id, toId)]);
  if (registration?.status !== 'confirmed') throw new LiveQuizError(404, 'Only players in this quiz can be gifted.', { field: 'to' });
  if (member?.removed) throw new LiveQuizError(409, 'That player was removed from this quiz.', { field: 'to' });

  const share = setting('gift_host_share_percent');
  let saved;
  try {
    saved = await sequelize.transaction(async (transaction) => {
      const id = uuidv4();
      let paid = null;
      const short = {};
      for (const currency of rules.payOrder(row.currency)) {
        const rate = minorPerPoint(currency);
        const amountMinor = rules.priceMinor(gift, rate);
        const result = await money.debit(
          {
            userId: user.id,
            currency,
            amountMinor,
            reference: `LQGIFT-${id}`,
            description: `Gift (${gift.name}) to a player in quiz: ${row.title}`,
            metadata: { kind: 'live_quiz_gift_to_player', episodeId: row.id, giftId: id, code: gift.code, points: gift.points, recipientId: toId },
          },
          transaction
        );
        if (result.ok) {
          paid = { currency, rate, amountMinor };
          break;
        }
        short[currency] = { price: amountMinor / 100, balance: result.balanceMinor / 100 };
      }
      if (!paid) {
        throw new LiveQuizError(402, 'Not enough in your wallet for this gift. Top up to send it.', { details: { gift: gift.code, wallets: short } });
      }
      const playerShare = rules.hostShareMinor(paid.amountMinor, share);
      if (playerShare > 0) {
        await money.credit(
          {
            userId: toId,
            currency: paid.currency,
            amountMinor: playerShare,
            reference: `LQGIFTP-${id}`,
            description: `Gift (${gift.name}) from the host in quiz: ${row.title}`,
            metadata: { kind: 'live_quiz_gift_from_host', episodeId: row.id, giftId: id, senderId: user.id },
          },
          transaction
        );
      }
      const [inserted] = await store.select(
        `INSERT INTO live_quiz_gifts (id, episode_id, sender_id, host_id, recipient_id, gift_code, points, amount_minor, currency, minor_per_point, host_share_minor, idempotency_key)
         VALUES (:id, :episodeId, :senderId, :hostId, :recipientId, :code, :points, :amountMinor, :currency, :rate, :share, :key) RETURNING *`,
        { id, episodeId: row.id, senderId: user.id, hostId: row.host_id, recipientId: toId, code: gift.code, points: gift.points, amountMinor: paid.amountMinor, currency: paid.currency, rate: paid.rate, share: playerShare, key },
        transaction
      );
      return inserted;
    });
  } catch (error) {
    if (error?.name === 'SequelizeUniqueConstraintError' || error?.parent?.code === '23505') {
      const winner = await findExisting(user.id, key);
      if (winner) return { gift: describe(winner), replay: true, balances: await balancesOf(user.id) };
    }
    throw error;
  }

  const [sender, recipient] = await Promise.all([data.person(user.id), data.person(toId)]);
  events.emit(row.id, 'gift', {
    giftId: saved.id,
    code: gift.code,
    points: gift.points,
    from: { id: user.id, name: sender.name },
    to: { id: toId, name: recipient.name },
  });
  return { gift: describe(saved), replay: false, balances: await balancesOf(user.id) };
}

module.exports = { catalogue, send };
