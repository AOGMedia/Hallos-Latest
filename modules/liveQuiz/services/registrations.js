const { v4: uuidv4 } = require('uuid');
const sequelize = require('../../../config/db');
const gatewayMode = require('../../../services/gatewayModeService');
const { LiveQuizError } = require('../errors');
const rules = require('../rules/registration');
const { minorPerPoint } = require('../limits');
const money = require('./money');
const store = require('./store');
const checkout = require('./checkout');
const { isUuid } = require('./taxonomy');

/**
 * Contestants registering for a quiz class: free, from the main wallet, or by
 * card. Registration fees are held (never credited to anyone) until the quiz
 * ends; a cancelled quiz refunds every one of them in full.
 *
 * Locking order, everywhere: episode row, then registration, then payment.
 * The episode lock makes "is there still a place?" and "is it still open?"
 * exact, even with many people registering at once.
 */

const select = store.select;
const run = store.run;
const conflict = (message, extra) => new LiveQuizError(409, message, extra);

async function lockedRegistration(episodeId, userId, transaction) {
  const [row] = await select(
    'SELECT * FROM live_quiz_registrations WHERE episode_id = :episodeId AND user_id = :userId FOR UPDATE',
    { episodeId, userId },
    transaction
  );
  return row ?? null;
}

async function counts(episodeId, teamId, transaction) {
  const [row] = await select(
    `SELECT COUNT(*)::int AS confirmed,
            COUNT(*) FILTER (WHERE team_id = :teamId)::int AS team_confirmed
       FROM live_quiz_registrations WHERE episode_id = :episodeId AND status = 'confirmed'`,
    { episodeId, teamId: teamId ?? '00000000-0000-0000-0000-000000000000' },
    transaction
  );
  return { confirmed: row.confirmed, teamConfirmed: row.team_confirmed };
}

const episodeFacts = (row) => ({
  status: row.status,
  startsAt: row.starts_at,
  maxContestants: row.max_contestants,
  kind: row.kind,
  hostId: row.host_id,
});

/** The team picked by id or by its join link token, for competitions; null otherwise. */
function pickTeam(row, teams, { teamId, teamToken }) {
  if (row.kind !== 'competition') return null;
  const team = teamToken ? teams.find((t) => t.join_token === teamToken) : teams.find((t) => t.id === teamId);
  if ((teamId || teamToken) && !team) throw new LiveQuizError(400, 'That team isn’t part of this quiz.', { field: 'teamId' });
  return team ?? null;
}

async function confirm(registrationId, { method, isTest = false }, transaction) {
  await run(
    `UPDATE live_quiz_registrations
        SET status = 'confirmed', method = :method, is_test = :isTest, confirmed_at = NOW(), cancelled_at = NULL
      WHERE id = :registrationId`,
    { registrationId, method, isTest },
    transaction
  );
}

async function emailOf(userId) {
  const [row] = await select('SELECT email, firstname FROM "Users" WHERE id = :userId', { userId });
  return row ?? null;
}

/**
 * Registers `user` for an episode. Returns one of
 *   { status: 'confirmed', registration }
 *   { status: 'checkout', url }          card: open this to pay
 * Throws 409 (full, started, already registered…), 402 (wallet short, with
 * details { currency, amount, balance, shortfall }) or 400 (bad input).
 */
async function register(user, episodeId, body) {
  store.assertReady();
  const outcome = await sequelize.transaction(async (transaction) => {
    const row = await store.loadEpisode(episodeId, { transaction, lock: true });
    return enrol(user, row, body, transaction);
  });
  return afterEnrol(user, episodeId, outcome);
}

/**
 * Registers `user` for one locked episode, inside the caller's transaction.
 * Returns { status: 'confirmed', row } or { status: 'checkout', row, payment }.
 */
async function enrol(user, row, body, transaction) {
  const { teams } = await store.loadChildren(row, transaction);
  const input = rules.cleanRegisterInput(body, { pricePoints: row.price_points });
  const team = pickTeam(row, teams, input);

  const existing = await lockedRegistration(row.id, user.id, transaction);
  if (existing?.status === 'confirmed') throw conflict('You’re already registered for this quiz.', { field: 'registration' });

  const { confirmed, teamConfirmed } = await counts(row.id, team?.id, transaction);
  const block = rules.registrationBlock({ episode: episodeFacts(row), userId: user.id, confirmed, team, teamConfirmed, now: new Date() });
  if (block) throw conflict(block);

  const registrationId = existing?.id ?? uuidv4();
  if (existing) {
    await run(
      "UPDATE live_quiz_registrations SET team_id = :teamId, method = :method, status = 'pending', cancelled_at = NULL WHERE id = :id",
      { id: existing.id, teamId: team?.id ?? null, method: input.method },
      transaction
    );
  } else {
    await run(
      `INSERT INTO live_quiz_registrations (id, episode_id, user_id, team_id, status, method)
       VALUES (:id, :episodeId, :userId, :teamId, 'pending', :method)`,
      { id: registrationId, episodeId: row.id, userId: user.id, teamId: team?.id ?? null, method: input.method },
      transaction
    );
  }

  if (input.method === 'free') {
    await confirm(registrationId, { method: 'free' }, transaction);
    await store.logActivity(row.id, user.id, 'registered', { method: 'free' }, transaction);
    return { status: 'confirmed', row };
  }

  const rate = minorPerPoint(input.currency);
  const amountMinor = rules.feeFor(row.price_points, rate);
  const paymentId = uuidv4();
  const base = {
    id: paymentId,
    registrationId,
    episodeId: row.id,
    userId: user.id,
    amountMinor,
    currency: input.currency,
    pricePoints: Number(row.price_points),
    minorPerPoint: rate,
  };

  if (input.method === 'wallet') {
    const reference = `LQREG-${paymentId}`;
    const paid = await money.debit(
      {
        userId: user.id,
        currency: input.currency,
        amountMinor,
        reference,
        description: `Quiz class entry: ${row.title}`,
        metadata: { kind: 'live_quiz_registration', episodeId: row.id, registrationId, paymentId },
      },
      transaction
    );
    if (!paid.ok) {
      throw new LiveQuizError(402, 'Your wallet doesn’t have enough for the entry fee. Top up or pay by card.', {
        details: { currency: input.currency, amount: amountMinor / 100, balance: paid.balanceMinor / 100, shortfall: paid.shortfallMinor / 100 },
      });
    }
    await insertPayment({ ...base, method: 'wallet', gateway: null, reference, status: 'paid' }, transaction);
    await confirm(registrationId, { method: 'wallet' }, transaction);
    await store.logActivity(row.id, user.id, 'registered', { method: 'wallet', amount: amountMinor / 100, currency: input.currency }, transaction);
    return { status: 'confirmed', row };
  }

  const problem = rules.cardProblem({ currency: input.currency, amountMinor });
  if (problem) throw new LiveQuizError(400, problem, { field: 'method' });
  // The gateway chosen for this currency in the admin (Paystack/Stripe unless switched to Whop).
  const gateway = require('../../../services/gatewaySelectionService').checkoutGateway(input.currency) || rules.gatewayFor(input.currency);
  // Stripe chooses its own reference (the session id); it replaces this one once known.
  const reference = cardReference(gateway, paymentId);
  await insertPayment({ ...base, method: 'card', gateway, reference, status: 'initiated' }, transaction);
  return { status: 'checkout', row, payment: { ...base, gateway } };
}

/** Our reference for a card payment: LQR (Paystack), LQW (Whop), LQS (Stripe, replaced by its session id). */
const cardReference = (gateway, paymentId) => (gateway === 'paystack' ? `LQR-${paymentId}` : gateway === 'whop' ? `LQW-${paymentId}` : `LQS-${paymentId}`);

/**
 * Opens the card checkout. If the chosen gateway is down and failover is on,
 * the payment moves to the other gateway (new reference) and opens there.
 */
async function openCheckout(payment, contact, title) {
  const selection = require('../../../services/gatewaySelectionService');
  try {
    return { payment, opened: await checkout.start({ payment, email: contact.email, title }) };
  } catch (error) {
    const fallback = selection.isOutage(error) ? selection.failoverGateway(payment.currency, payment.gateway) : null;
    if (!fallback || fallback === payment.gateway) throw error;
    console.warn(`[LiveQuiz] ${payment.gateway} is down; this card payment fails over to ${fallback}.`);
    const moved = { ...payment, gateway: fallback };
    await run("UPDATE live_quiz_payments SET gateway = :gateway, reference = :reference WHERE id = :id AND status = 'initiated'", {
      id: payment.id,
      gateway: fallback,
      reference: cardReference(fallback, payment.id),
    });
    return { payment: moved, opened: await checkout.start({ payment: moved, email: contact.email, title }) };
  }
}

/** After the commit: emails for a confirmed place, or open the card checkout. */
async function afterEnrol(user, episodeId, outcome) {
  if (outcome.status === 'confirmed') {
    afterRegistered(user.id, outcome.row);
    return { status: 'confirmed', registration: await mine(user, episodeId) };
  }

  // Card: open the checkout outside the transaction (a slow gateway must not hold the lock).
  let { payment } = outcome;
  try {
    const contact = await emailOf(user.id);
    if (!contact?.email) throw new Error('No email on the account.');
    const result = await openCheckout(payment, contact, outcome.row.title);
    payment = result.payment;
    const { opened } = result;
    if (opened.reference !== cardReference(payment.gateway, payment.id)) {
      await run('UPDATE live_quiz_payments SET reference = :reference WHERE id = :id', { id: payment.id, reference: opened.reference });
    }
    return {
      status: 'checkout',
      url: opened.url,
      gateway: payment.gateway,
      ...(opened.whop ? { whop: opened.whop } : {}),
    };
  } catch (error) {
    console.error('[LiveQuiz] Card checkout failed to open:', error.response?.data?.message || error.message);
    await run("UPDATE live_quiz_payments SET status = 'abandoned', last_error = :message WHERE id = :id AND status = 'initiated'", {
      id: payment.id,
      message: String(error.message).slice(0, 500),
    });
    throw new LiveQuizError(502, 'Couldn’t open the card payment. Try again, or pay from your wallet.');
  }
}

function insertPayment(p, transaction) {
  return run(
    `INSERT INTO live_quiz_payments
       (id, registration_id, episode_id, user_id, method, gateway, reference, amount_minor, currency, price_points, minor_per_point, status, paid_at)
     VALUES (:id, :registrationId, :episodeId, :userId, :method, :gateway, :reference, :amountMinor, :currency, :pricePoints, :minorPerPoint, :status,
             CASE WHEN :status = 'paid' THEN NOW() ELSE NULL END)`,
    { ...p },
    transaction
  );
}

/**
 * A card payment arrived (webhook) or the buyer came back from checkout.
 * Safe to call any number of times for the same payment. If the place is gone
 * by then (full, started, cancelled, already registered), the payment is kept
 * and queued for a full refund instead.
 * `paid`: what checkout.read() returned. Returns { handled, confirmed, refundReason }.
 */
async function settleCard(paid) {
  if (!paid?.paid) return { handled: false };
  // Find the payment first without locks, so the episode can be locked first.
  const [found] = await select(
    `SELECT id, episode_id FROM live_quiz_payments
      WHERE method = 'card' AND (reference = :reference ${paid.paymentId && isUuid(paid.paymentId) ? 'OR id = :paymentId' : ''})
      LIMIT 1`,
    { reference: paid.reference, paymentId: paid.paymentId }
  );
  if (!found) return { handled: false };

  const result = await sequelize.transaction(async (transaction) => {
    const row = await store.loadEpisode(found.episode_id, { transaction, lock: true });
    const [payment] = await select('SELECT * FROM live_quiz_payments WHERE id = :id FOR UPDATE', { id: found.id }, transaction);
    if (!['initiated', 'abandoned'].includes(payment.status)) return { handled: true, already: true };
    if (payment.reference !== paid.reference && !payment.reference.startsWith('LQS-')) return { handled: false };

    const [registration] = await select('SELECT * FROM live_quiz_registrations WHERE id = :id FOR UPDATE', { id: payment.registration_id }, transaction);
    let refundReason = null;
    if (paid.currency !== payment.currency || paid.amountMinor < Number(payment.amount_minor)) refundReason = 'amount_mismatch';
    else if (registration.status === 'confirmed') refundReason = 'duplicate';
    else {
      const teams = registration.team_id ? await select('SELECT * FROM live_quiz_teams WHERE id = :id', { id: registration.team_id }, transaction) : [];
      const team = teams[0] ?? null;
      const { confirmed, teamConfirmed } = await counts(row.id, team?.id, transaction);
      const block = rules.registrationBlock({ episode: episodeFacts(row), userId: registration.user_id, confirmed, team, teamConfirmed, now: new Date() });
      if (block) refundReason = 'not_available';
    }

    await run(
      `UPDATE live_quiz_payments
          SET reference = :reference, is_test = :isTest, paid_at = NOW(),
              status = CASE WHEN :refundReason::text IS NULL THEN 'paid' ELSE 'refund_pending' END,
              refund_reason = :refundReason, next_attempt_at = CASE WHEN :refundReason::text IS NULL THEN NULL ELSE NOW() END
        WHERE id = :id`,
      { id: payment.id, reference: paid.reference, isTest: Boolean(paid.isTest), refundReason },
      transaction
    );
    if (!refundReason) {
      await confirm(registration.id, { method: 'card', isTest: Boolean(paid.isTest) }, transaction);
      await store.logActivity(row.id, registration.user_id, 'registered', { method: 'card', amount: Number(payment.amount_minor) / 100, currency: payment.currency, test: Boolean(paid.isTest) }, transaction);
    } else {
      await store.logActivity(row.id, registration.user_id, 'payment_refund_queued', { reason: refundReason }, transaction);
    }
    return { handled: true, confirmed: !refundReason, refundReason, row, userId: registration.user_id, payment };
  });

  if (result.handled && !result.already && paid.isTest) {
    gatewayMode.recordTestPayment({
      reference: paid.reference,
      gateway: result.payment.gateway,
      kind: 'live_quiz_registration',
      userId: result.userId,
      amount: paid.amountMinor / 100,
      currency: paid.currency,
    });
  }
  if (result.confirmed) afterRegistered(result.userId, result.row);
  else if (result.refundReason) {
    require('../notify').tellContestant(result.userId, result.row.id, 'payment_refunding', { title: result.row.title, reason: result.refundReason });
  }
  return { handled: result.handled, confirmed: Boolean(result.confirmed), refundReason: result.refundReason ?? null };
}

/** From the payment webhooks: `data` is the gateway's (signature-checked) payment object. */
async function handleGatewayPayment(gateway, data) {
  return settleCard(checkout.read(gateway, data));
}

/** The buyer is back from checkout: ask the gateway, then settle. */
async function verify(user, reference) {
  store.assertReady();
  if (typeof reference !== 'string' || !reference || reference.length > 120) throw new LiveQuizError(400, 'That payment reference isn’t valid.');
  const [payment] = await select(
    "SELECT * FROM live_quiz_payments WHERE reference = :reference AND user_id = :userId AND method = 'card'",
    { reference, userId: user.id }
  );
  if (!payment) throw new LiveQuizError(404, 'We couldn’t find that payment.');
  if (['initiated', 'abandoned'].includes(payment.status)) {
    let paid;
    try {
      paid = await checkout.verify({ gateway: payment.gateway, reference, userId: user.id });
    } catch (error) {
      console.error('[LiveQuiz] Verifying a card payment failed:', error.message);
      throw new LiveQuizError(502, 'We couldn’t check your payment yet. If you paid, your place will appear in a minute.');
    }
    await settleCard(paid);
  }
  const [episode] = await select('SELECT episode_id FROM live_quiz_payments WHERE id = :id', { id: payment.id });
  return mine(user, episode.episode_id);
}

/** This person's registration for an episode, for the quiz page. */
async function mine(user, episodeId) {
  if (!user || !isUuid(episodeId)) return null;
  const [row] = await select(
    `SELECT r.*, t.name AS team_name, t.colour AS team_colour,
            p.status AS payment_status, p.amount_minor, p.currency, p.refund_reason
       FROM live_quiz_registrations r
       LEFT JOIN live_quiz_teams t ON t.id = r.team_id
       LEFT JOIN LATERAL (
         SELECT * FROM live_quiz_payments WHERE registration_id = r.id
          ORDER BY (status = 'paid') DESC, created_at DESC LIMIT 1
       ) p ON true
      WHERE r.episode_id = :episodeId AND r.user_id = :userId`,
    { episodeId, userId: user.id }
  );
  return row ? toRegistration(row) : null;
}

const toRegistration = (row) => ({
  id: row.id,
  status: row.status,
  method: row.method,
  team: row.team_id ? { id: row.team_id, name: row.team_name, colour: row.team_colour } : null,
  payment: row.amount_minor != null ? { status: row.payment_status, amount: Number(row.amount_minor) / 100, currency: row.currency, refundReason: row.refund_reason } : null,
  registeredAt: row.confirmed_at,
  cancelledAt: row.cancelled_at,
  isTest: row.is_test,
});

/** Everything this person registered for, soonest first. */
async function listMine(user) {
  store.assertReady();
  const rows = await select(
    `SELECT r.id AS registration_id, r.status AS registration_status, r.method, r.confirmed_at,
            e.id, e.status, e.starts_at, e.duration_minutes, s.title, s.cover_url, s.kind, t.name AS team_name, t.colour AS team_colour
       FROM live_quiz_registrations r
       JOIN live_quiz_episodes e ON e.id = r.episode_id
       JOIN live_quiz_shows s ON s.id = e.show_id
       LEFT JOIN live_quiz_teams t ON t.id = r.team_id
      WHERE r.user_id = :userId AND r.status IN ('confirmed', 'cancelled')
      ORDER BY (e.status IN ('open', 'live')) DESC, e.starts_at ASC
      LIMIT 200`,
    { userId: user.id }
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      title: r.title,
      coverUrl: r.cover_url,
      kind: r.kind,
      status: r.status,
      startsAt: r.starts_at,
      durationMinutes: r.duration_minutes,
      registration: { id: r.registration_id, status: r.registration_status, method: r.method, registeredAt: r.confirmed_at },
      team: r.team_name ? { name: r.team_name, colour: r.team_colour } : null,
    })),
  };
}

/** Leaving a free quiz. Paid places stay (a cancelled quiz refunds them in full). */
async function leave(user, episodeId) {
  store.assertReady();
  await sequelize.transaction(async (transaction) => {
    const row = await store.loadEpisode(episodeId, { transaction, lock: true });
    const registration = await lockedRegistration(row.id, user.id, transaction);
    if (!registration || registration.status !== 'confirmed') throw new LiveQuizError(404, 'You aren’t registered for this quiz.');
    if (registration.method !== 'free') {
      throw conflict('Paid places can’t be given up. If the quiz is cancelled, you get a full refund.');
    }
    if (row.status !== 'open') throw conflict('This quiz has already started.');
    await run("UPDATE live_quiz_registrations SET status = 'cancelled', cancelled_at = NOW() WHERE id = :id", { id: registration.id }, transaction);
    await store.logActivity(row.id, user.id, 'left', {}, transaction);
  });
  return mine(user, episodeId);
}

/**
 * The episode is being cancelled (caller holds the episode lock): every
 * registration is cancelled and every held fee goes back. Wallet payments are
 * credited back right here; card payments are queued for the refund worker,
 * which sends them back through the gateway they came from.
 * Returns the people to tell: [{ userId, amount, currency, method }].
 */
async function cancelAll(row, transaction) {
  const payments = await select(
    "SELECT * FROM live_quiz_payments WHERE episode_id = :episodeId AND status IN ('paid', 'initiated') FOR UPDATE",
    { episodeId: row.id },
    transaction
  );
  for (const p of payments) {
    if (p.status === 'initiated') {
      // Never completed. If it is paid later, settleCard sees the quiz is cancelled and refunds it.
      await run("UPDATE live_quiz_payments SET status = 'abandoned' WHERE id = :id", { id: p.id }, transaction);
    } else if (p.method === 'wallet') {
      const reference = `LQREGREF-${p.id}`;
      await money.credit(
        {
          userId: p.user_id,
          currency: p.currency,
          amountMinor: Number(p.amount_minor),
          reference,
          description: `Refund, quiz class cancelled: ${row.title}`,
          metadata: { kind: 'live_quiz_registration_refund', episodeId: row.id, paymentId: p.id },
        },
        transaction
      );
      await run(
        "UPDATE live_quiz_payments SET status = 'refunded', refund_reason = 'cancelled', refund_reference = :reference, refunded_at = NOW() WHERE id = :id",
        { id: p.id, reference },
        transaction
      );
    } else {
      await run(
        "UPDATE live_quiz_payments SET status = 'refund_pending', refund_reason = 'cancelled', next_attempt_at = NOW() WHERE id = :id",
        { id: p.id },
        transaction
      );
    }
  }
  const people = await select(
    "SELECT user_id FROM live_quiz_registrations WHERE episode_id = :episodeId AND status = 'confirmed'",
    { episodeId: row.id },
    transaction
  );
  await run(
    "UPDATE live_quiz_registrations SET status = 'cancelled', cancelled_at = NOW() WHERE episode_id = :episodeId AND status IN ('confirmed', 'pending')",
    { episodeId: row.id },
    transaction
  );
  const paidBy = new Map(payments.filter((p) => p.status === 'paid').map((p) => [p.user_id, p]));
  return people.map((r) => {
    const p = paidBy.get(r.user_id);
    return { userId: r.user_id, amount: p ? Number(p.amount_minor) / 100 : 0, currency: p?.currency ?? null, method: p?.method ?? 'free' };
  });
}

/** Confirmed contestants for the host and staff: names and teams, never contact details. */
async function contestants(episodeId) {
  const rows = await select(
    `SELECT r.id, r.user_id, r.method, r.confirmed_at, r.is_test, u.firstname, u.lastname, t.name AS team_name, t.colour AS team_colour
       FROM live_quiz_registrations r
       JOIN "Users" u ON u.id = r.user_id
       LEFT JOIN live_quiz_teams t ON t.id = r.team_id
      WHERE r.episode_id = :episodeId AND r.status = 'confirmed'
      ORDER BY r.confirmed_at ASC`,
    { episodeId }
  );
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    name: [r.firstname, r.lastname].filter(Boolean).join(' ') || 'Hallos user',
    method: r.method,
    team: r.team_name ? { name: r.team_name, colour: r.team_colour } : null,
    registeredAt: r.confirmed_at,
    isTest: r.is_test,
  }));
}

/** Counts for the host's builder and the staff page. */
async function summaryOf(episodeId) {
  const [row] = await select(
    `SELECT COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed FROM live_quiz_registrations WHERE episode_id = :episodeId`,
    { episodeId }
  );
  const money = await select(
    `SELECT currency, status, COUNT(*)::int AS count, COALESCE(SUM(amount_minor), 0)::bigint AS amount
       FROM live_quiz_payments WHERE episode_id = :episodeId AND status <> 'initiated' AND status <> 'abandoned'
      GROUP BY currency, status`,
    { episodeId }
  );
  return {
    confirmed: row?.confirmed ?? 0,
    payments: money.map((m) => ({ currency: m.currency, status: m.status, count: m.count, amount: Number(m.amount) / 100 })),
  };
}

function afterRegistered(userId, row) {
  require('../notify').tellContestant(userId, row.id, 'registered', { title: row.title, startsAt: row.starts_at });
}

/**
 * Registers `user` for every upcoming episode of a show in one go (step 6).
 * Free episodes are free; paid ones come out of the wallet, all in one
 * transaction: either every fee is paid or none is. Episodes already joined,
 * full or closed are skipped and listed. Cards aren't offered here (one
 * checkout per episode would be a poor experience); the page says so.
 * Returns { registered: [...], skipped: [{ id, number, reason }], charged }.
 */
async function registerAll(user, showId, body) {
  store.assertReady();
  if (!isUuid(showId)) throw store.notFound();
  const input = body && typeof body === 'object' ? body : {};
  if (input.method === 'card') {
    throw new LiveQuizError(400, 'To join every episode at once, pay from your wallet. Or register for each episode on its own.', { field: 'method' });
  }
  const currency = input.currency ?? null;

  const outcome = await sequelize.transaction(async (transaction) => {
    // Locked in a fixed order (by id), so two people doing this at once can't deadlock.
    const ids = await select(
      "SELECT id FROM live_quiz_episodes WHERE show_id = :showId AND status = 'open' AND starts_at > NOW() ORDER BY id",
      { showId },
      transaction
    );
    if (!ids.length) throw new LiveQuizError(409, 'There are no upcoming episodes to join right now.');
    const registered = [];
    const skipped = [];
    let chargedMinor = 0;
    for (const { id } of ids) {
      const row = await store.loadEpisode(id, { transaction, lock: true });
      const paid = Number(row.price_points) > 0;
      try {
        await enrol(user, row, { ...input, method: paid ? 'wallet' : 'free', currency }, transaction);
        registered.push(row);
        if (paid) chargedMinor += rules.feeFor(row.price_points, minorPerPoint(currency));
      } catch (error) {
        // Already in, full or closed: checked before anything was written, so skip it.
        if (error instanceof LiveQuizError && error.status === 409) {
          skipped.push({ id: row.id, number: row.number, startsAt: row.starts_at, reason: error.message });
          continue;
        }
        if (error instanceof LiveQuizError && error.status === 402) {
          // Nothing is kept: say what every remaining episode would cost.
          const rest = (await Promise.all(ids.map(({ id: other }) => store.loadEpisode(other, { transaction }))))
            .filter((e) => !skipped.some((s) => s.id === e.id))
            .reduce((sum, e) => sum + rules.feeFor(e.price_points, minorPerPoint(currency)), 0);
          const balance = Number(error.details?.balance ?? 0) * 100 + chargedMinor;
          throw new LiveQuizError(402, 'Your wallet doesn’t have enough for every episode. Top up, or register for each episode on its own.', {
            details: { currency, amount: rest / 100, balance: balance / 100, shortfall: Math.max(0, rest - balance) / 100 },
          });
        }
        throw error;
      }
    }
    if (!registered.length) {
      const reasons = [...new Set(skipped.map((s) => s.reason))];
      throw new LiveQuizError(409, reasons.length === 1 ? reasons[0] : 'You’re already in every upcoming episode you can join.');
    }
    return { registered, skipped, chargedMinor };
  });

  for (const row of outcome.registered) afterRegistered(user.id, row);
  return {
    registered: outcome.registered.map((r) => ({ id: r.id, number: r.number, startsAt: r.starts_at })),
    skipped: outcome.skipped,
    charged: outcome.chargedMinor > 0 ? { amount: outcome.chargedMinor / 100, currency } : null,
  };
}

module.exports = { register, registerAll, settleCard, handleGatewayPayment, verify, mine, listMine, leave, cancelAll, contestants, summaryOf, toRegistration };
