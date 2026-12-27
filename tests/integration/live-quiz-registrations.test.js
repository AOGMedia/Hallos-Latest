/**
 * Registering for quiz classes, end to end against the real server, database
 * and the local fake gateways: free places, wallet and card payments (webhook
 * and return-from-checkout), teams and join links, cancellation refunds, and
 * the minute jobs (refunds and reminders). Every wallet movement is checked
 * against the ledger, and card money must never turn into a content purchase.
 *
 * Quiz classes start switched off (staff only), so hosts and contestants here
 * are staff with an unrelated permission. Nothing here turns the switch on.
 */
const { RUN, api, query, makeUser, makeStaff, balance, ledger, closeDb } = require('./helpers/client');
const { config: testConfig } = require('./helpers/config');
const { startFakeGateways, stopFakeGateways, resetFakeGateways, calls, behaviour, markPaid, openedCheckout, paystackWebhook, stripeWebhook, deliver } = require('./helpers/fakeGateways');

const BASE = '/api/live-quiz';
let host;
let reviewer; // livequiz.view + livequiz.review
let manager; // livequiz.view + livequiz.manage
let reader; // livequiz.view only
let config;

beforeAll(async () => {
  await startFakeGateways();
  host = await makeStaff(['audit.view'], { firstname: 'RegHost' });
  reviewer = await makeStaff(['livequiz.view', 'livequiz.review']);
  manager = await makeStaff(['livequiz.view', 'livequiz.manage']);
  reader = await makeStaff(['livequiz.view']);
  config = (await api('GET', `${BASE}/config`, { token: host.token })).body.data;
});
afterAll(async () => {
  await stopFakeGateways();
  await closeDb();
});
beforeEach(resetFakeGateways);

const as = (person) => ({
  get: (path) => api('GET', BASE + path, { token: person.token }),
  post: (path, body) => api('POST', BASE + path, { token: person.token, body: body ?? {} }),
  put: (path, body) => api('PUT', BASE + path, { token: person.token, body }),
  del: (path) => api('DELETE', BASE + path, { token: person.token }),
});

/** A contestant who can see quiz classes while they are staff only. */
const contestant = (name = 'Player') => makeStaff(['audit.view'], { firstname: name });

async function setBalance(user, amount, currency = 'USD') {
  await query(
    `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 0, NOW(), NOW())
     ON CONFLICT (user_id, currency) DO UPDATE SET balance_available = EXCLUDED.balance_available`,
    [user.id, currency, Math.round(amount * 100)]
  );
}

const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();

const quiz = (extra = {}) => ({
  title: `Registration night ${RUN}`,
  description: 'Come and play.',
  currency: 'USD',
  startsAt: inHours(config.limits.noticeHours + 48),
  questions: Array.from({ length: config.limits.questionsMin }, (_, i) => ({
    text: `Registration question ${i + 1} ${RUN}?`,
    options: ['Right', 'Wrong'],
    correctIndex: 0,
    difficulty: 'easy',
  })),
  rewards: {}, // nothing to hold: approving opens it straight away
  ...extra,
});

/** A quiz approved and open for registration. */
async function openQuiz(extra = {}) {
  const created = await as(host).post('/classes', quiz(extra));
  expect(created.status).toBe(201);
  const submitted = await as(host).post(`/classes/${created.body.data.id}/submit`);
  expect(submitted.status).toBe(200);
  const approved = await as(reviewer).post(`/admin/classes/${created.body.data.id}/approve`);
  expect(approved.body.data.status).toBe('open');
  return approved.body.data;
}

/** The entry fee in a currency, as the server works it out. */
const feeIn = (points, currency) => Math.round(points * config.pointValue[currency] * 100) / 100;
const paidPrice = () => Math.max(config.limits.priceMin, 1);

const paymentsOf = async (episodeId, userId) =>
  (await query('SELECT * FROM live_quiz_payments WHERE episode_id = $1 AND user_id = $2 ORDER BY created_at', [episodeId, userId])).rows;

/** Waits (up to `ms`) for the minute sweep to make `check` true. */
async function eventually(check, ms = 80_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return check();
}

describe('finding quiz classes', () => {
  test('open quizzes are listed and have a page; never the answers', async () => {
    const q = await openQuiz();
    const player = await contestant();
    // Soonest first, a page at a time (the shared test database holds quizzes from earlier runs).
    let card;
    for (let page = 1; !card; page += 1) {
      const list = await as(player).get(`/public/classes?limit=50&page=${page}`);
      expect(list.status).toBe(200);
      card = list.body.data.items.find((i) => i.id === q.id);
      if (page >= list.body.data.pagination.totalPages) break;
    }
    expect(card).toMatchObject({ status: 'open', title: q.title, registered: 0, host: { id: host.id } });

    const page = await as(player).get(`/public/classes/${q.id}`);
    expect(page.status).toBe(200);
    expect(page.body.data).toMatchObject({ id: q.id, isHost: false, registration: null, fees: null, pointsShort: expect.any(String) });
    expect(JSON.stringify(page.body.data)).not.toMatch(/correctIndex|Registration question/);
  });

  test('drafts are not public; their host can still preview them', async () => {
    const draft = (await as(host).post('/classes', quiz())).body.data;
    const player = await contestant();
    expect((await as(player).get(`/public/classes/${draft.id}`)).status).toBe(404);
    const preview = await as(host).get(`/public/classes/${draft.id}`);
    expect(preview.status).toBe(200);
    expect(preview.body.data.isHost).toBe(true);
  });

  test('while quiz classes are off, ordinary users and visitors see nothing', async () => {
    if (config.enabled) return;
    const q = await openQuiz();
    const user = await makeUser();
    expect((await api('GET', `${BASE}/public/classes`)).body.data.items).toEqual([]);
    expect((await api('GET', `${BASE}/public/classes/${q.id}`)).status).toBe(404);
    expect((await api('POST', `${BASE}/classes/${q.id}/register`, { token: user.token, body: {} })).status).toBe(403);
  });
});

describe('free places', () => {
  test('register, see it, leave, and come back', async () => {
    const q = await openQuiz();
    const player = await contestant();
    const res = await as(player).post(`/classes/${q.id}/register`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'confirmed', registration: { status: 'confirmed', method: 'free', payment: null } });

    expect((await as(player).post(`/classes/${q.id}/register`)).status).toBe(409);
    const mine = await as(player).get('/registrations/mine');
    expect(mine.body.data.items.find((i) => i.id === q.id)).toMatchObject({ registration: { status: 'confirmed' } });
    expect((await as(player).get(`/public/classes/${q.id}`)).body.data.registered).toBe(1);

    const left = await as(player).del(`/classes/${q.id}/registration`);
    expect(left.status).toBe(200);
    expect(left.body.data.status).toBe('cancelled');
    expect((await as(player).post(`/classes/${q.id}/register`)).body.data.status).toBe('confirmed');
  });

  test('the host cannot register for their own quiz', async () => {
    const q = await openQuiz();
    const res = await as(host).post(`/classes/${q.id}/register`);
    expect(res.status).toBe(409);
  });

  test('a full quiz turns people away, and the host sees who is in', async () => {
    const q = await openQuiz();
    await query('UPDATE live_quiz_episodes SET max_contestants = 1 WHERE id = $1', [q.id]);
    const first = await contestant('First');
    const second = await contestant('Second');
    expect((await as(first).post(`/classes/${q.id}/register`)).status).toBe(200);
    const full = await as(second).post(`/classes/${q.id}/register`);
    expect(full.status).toBe(409);
    expect(full.body.message).toMatch(/full/i);

    const list = await as(host).get(`/classes/${q.id}/registrations`);
    expect(list.status).toBe(200);
    expect(list.body.data.items).toEqual([expect.objectContaining({ userId: first.id, name: expect.stringContaining('First'), method: 'free' })]);
    expect(JSON.stringify(list.body.data)).not.toMatch(/@integration\.test/);
    expect((await as(host).get(`/classes/${q.id}`)).body.data.registrations).toEqual({ confirmed: 1 });
  });

  test('a started quiz is closed', async () => {
    const q = await openQuiz();
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() - interval '1 minute' WHERE id = $1", [q.id]);
    const res = await as(await contestant()).post(`/classes/${q.id}/register`);
    expect(res.status).toBe(409);
  });
});

describe('teams', () => {
  const teams = [{ name: 'Lions', colour: '#6a57e5' }, { name: 'Eagles', colour: '#00aa55' }];

  test('competitions need a team; the host shares a join link per team', async () => {
    const q = await openQuiz({ kind: 'competition', teams });
    const mineAsHost = (await as(host).get(`/classes/${q.id}`)).body.data;
    expect(mineAsHost.shareUrl).toBe(`http://localhost:8080/quiz-classes/${q.id}`);
    expect(mineAsHost.teamLinks).toHaveLength(2);
    const eagles = mineAsHost.teamLinks.find((t) => t.name === 'Eagles');
    const token = new URL(eagles.url).searchParams.get('team');

    const player = await contestant();
    const noTeam = await as(player).post(`/classes/${q.id}/register`);
    expect(noTeam.status).toBe(409);
    expect(noTeam.body.message).toMatch(/team/i);

    const page = await as(player).get(`/public/classes/${q.id}?team=${token}`);
    expect(page.body.data.joiningTeam).toMatchObject({ id: eagles.teamId, name: 'Eagles' });

    const joined = await as(player).post(`/classes/${q.id}/register`, { teamToken: token });
    expect(joined.status).toBe(200);
    expect(joined.body.data.registration.team).toMatchObject({ id: eagles.teamId, name: 'Eagles' });

    const other = await contestant();
    expect((await as(other).post(`/classes/${q.id}/register`, { teamId: '00000000-0000-0000-0000-000000000000' })).status).toBe(400);
  });

  test('a full team sends people to another one', async () => {
    const q = await openQuiz({ kind: 'competition', teams });
    const lions = (await as(host).get(`/classes/${q.id}`)).body.data.teams.find((t) => t.name === 'Lions');
    await query('UPDATE live_quiz_teams SET cap = 1 WHERE id = $1', [lions.id]);
    expect((await as(await contestant()).post(`/classes/${q.id}/register`, { teamId: lions.id })).status).toBe(200);
    const res = await as(await contestant()).post(`/classes/${q.id}/register`, { teamId: lions.id });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/team is full/i);
  });
});

describe('paying from the wallet', () => {
  test('an empty wallet says how much is short; a funded one pays and is in the ledger', async () => {
    const price = paidPrice();
    const q = await openQuiz({ pricePoints: price });
    const fee = feeIn(price, 'USD');
    const player = await contestant();

    const page = (await as(player).get(`/public/classes/${q.id}`)).body.data;
    expect(page.fees).toMatchObject({ USD: { amount: fee }, NGN: { amount: feeIn(price, 'NGN'), card: true } });
    expect((await as(player).post(`/classes/${q.id}/register`)).status).toBe(400); // no method chosen

    await setBalance(player, 0);
    const short = await as(player).post(`/classes/${q.id}/register`, { method: 'wallet', currency: 'USD' });
    expect(short.status).toBe(402);
    expect(short.body.details).toMatchObject({ currency: 'USD', amount: fee, balance: 0, shortfall: fee });

    await setBalance(player, 20);
    const paid = await as(player).post(`/classes/${q.id}/register`, { method: 'wallet', currency: 'USD' });
    expect(paid.status).toBe(200);
    expect(paid.body.data.registration).toMatchObject({ status: 'confirmed', method: 'wallet', payment: { status: 'paid', amount: fee, currency: 'USD' } });
    expect(await balance(player.id, 'USD')).toBeCloseTo(20 - fee, 2);
    const rows = await ledger(player.id, 'USD');
    expect(rows[rows.length - 1]).toMatchObject({ type: 'transfer_out', amount: fee, status: 'completed' });
    expect(rows[rows.length - 1].reference).toMatch(/^LQREG-/);

    // Paid places can't be given up (a cancelled quiz refunds them).
    expect((await as(player).del(`/classes/${q.id}/registration`)).status).toBe(409);
    expect(calls).toHaveLength(0); // no gateway involved
  });
});

describe('paying by card', () => {
  test('Paystack: checkout opens for the right amount; the webhook confirms the place once', async () => {
    const price = paidPrice();
    const q = await openQuiz({ pricePoints: price });
    const fee = feeIn(price, 'NGN');
    const player = await contestant();

    const res = await as(player).post(`/classes/${q.id}/register`, { method: 'card', currency: 'NGN' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'checkout', url: expect.stringMatching(/^https:\/\/checkout\.fake\/LQR-/) });

    const [payment] = await paymentsOf(q.id, player.id);
    expect(payment).toMatchObject({ method: 'card', gateway: 'paystack', status: 'initiated', currency: 'NGN' });
    const opened = openedCheckout(payment.reference);
    expect(opened).toMatchObject({ amount: Math.round(fee * 100), currency: 'NGN', callback: `http://localhost:8080/quiz-classes/${q.id}?payment=done` });
    expect(opened.metadata).toMatchObject({ type: 'live_quiz_registration', paymentId: payment.id, episodeId: q.id });

    // Not confirmed until paid.
    expect((await as(player).get(`/public/classes/${q.id}`)).body.data.registration.status).toBe('pending');

    markPaid(payment.reference);
    const hook = paystackWebhook({ reference: payment.reference, amountNaira: fee, metadata: opened.metadata });
    expect((await deliver('paystack', hook)).status).toBe(200);
    const again = await deliver('paystack', paystackWebhook({ reference: payment.reference, amountNaira: fee, metadata: opened.metadata }));
    expect(again.status).toBe(200);

    const page = (await as(player).get(`/public/classes/${q.id}`)).body.data;
    expect(page.registration).toMatchObject({ status: 'confirmed', method: 'card', payment: { status: 'paid', amount: fee, currency: 'NGN' } });
    expect(page.registered).toBe(1);
    expect(await paymentsOf(q.id, player.id)).toHaveLength(1);

    // Never a content purchase, never anyone's wallet.
    const purchases = await query('SELECT COUNT(*)::int AS n FROM purchases WHERE payment_reference = $1', [payment.reference]);
    expect(purchases.rows[0].n).toBe(0);
    expect(await balance(host.id, 'NGN')).toBe(0);
  });

  test('Whop: when naira is switched to Whop, the buyer pays the fee on top and the webhook confirms the place once', async () => {
    const { getSuperAdmin } = require('./helpers/client');
    const { whopWebhook, whopPay, whopCheckoutFor } = require('./helpers/fakeGateways');
    const root = await getSuperAdmin();
    const switched = await api('PUT', '/api/admin/payments/selection/checkout_ngn', { token: root.token, body: { value: 'whop', note: 'Quiz test' } });
    expect(switched.status).toBe(200);
    try {
      const price = paidPrice();
      const q = await openQuiz({ pricePoints: price });
      const fee = feeIn(price, 'NGN');
      const player = await contestant();

      const res = await as(player).post(`/classes/${q.id}/register`, { method: 'card', currency: 'NGN' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'checkout', gateway: 'whop', url: expect.stringMatching(/^https:\/\/whop\.fake\/checkout\//) });
      expect(res.body.data.whop.checkoutConfigurationId).toMatch(/^ch_/);

      const [payment] = await paymentsOf(q.id, player.id);
      expect(payment).toMatchObject({ method: 'card', gateway: 'whop', status: 'initiated', currency: 'NGN', reference: `LQW-${payment.id}` });
      const checkout = whopCheckoutFor(payment.reference);
      expect(Math.round(checkout.body.variant.initial_price * 100)).toBeGreaterThan(Math.round(fee * 100)); // the Whop fee on top
      expect(checkout.body.redirect_url).toContain(`/quiz-classes/${q.id}?payment=done`);

      const paymentId = whopPay(checkout.id);
      const hook = whopWebhook({ type: 'payment.succeeded', data: { id: paymentId, metadata: { reference: payment.reference } } });
      expect((await deliver('whop', hook)).status).toBe(200);
      expect((await deliver('whop', whopWebhook({ type: 'payment.succeeded', data: { id: paymentId, metadata: { reference: payment.reference } } }))).status).toBe(200);

      const page = (await as(player).get(`/public/classes/${q.id}`)).body.data;
      // The fee held for the quiz is the price; the buyer's Whop fee never reaches anyone's balance.
      expect(page.registration).toMatchObject({ status: 'confirmed', method: 'card', payment: { status: 'paid', amount: fee, currency: 'NGN' } });
      expect(await paymentsOf(q.id, player.id)).toHaveLength(1);
      expect(await balance(host.id, 'NGN')).toBe(0);
    } finally {
      await api('PUT', '/api/admin/payments/selection/checkout_ngn', { token: root.token, body: { value: 'paystack', note: 'Quiz test done' } });
    }
  });

  test('Stripe: coming back from checkout confirms the place (no webhook needed)', async () => {
    const price = Math.max(paidPrice(), Math.ceil(0.5 / config.pointValue.USD));
    const q = await openQuiz({ pricePoints: price });
    const player = await contestant();

    const res = await as(player).post(`/classes/${q.id}/register`, { method: 'card', currency: 'USD' });
    expect(res.status).toBe(200);
    expect(res.body.data.url).toMatch(/^https:\/\/checkout\.fake\/cs_fake_/);
    const [payment] = await paymentsOf(q.id, player.id);
    expect(payment.reference).toMatch(/^cs_fake_/); // the session id replaced the placeholder
    expect(openedCheckout(payment.reference).success).toContain(`/quiz-classes/${q.id}?payment=done&session_id=`);

    // Back before paying: still waiting.
    const early = await as(player).post('/registrations/verify', { reference: payment.reference });
    expect(early.status).toBe(200);
    expect(early.body.data.status).toBe('pending');

    markPaid(payment.reference);
    const back = await as(player).post('/registrations/verify', { reference: payment.reference });
    expect(back.status).toBe(200);
    expect(back.body.data).toMatchObject({ status: 'confirmed', method: 'card', payment: { status: 'paid', currency: 'USD' } });

    // The webhook arriving afterwards changes nothing.
    const hook = stripeWebhook({ sessionId: payment.reference, amountDollars: feeIn(price, 'USD'), metadata: openedCheckout(payment.reference).metadata });
    expect((await deliver('stripe', hook)).status).toBe(200);
    expect((await paymentsOf(q.id, player.id))[0].status).toBe('paid');

    // Someone else can't verify this payment.
    expect((await as(await contestant()).post('/registrations/verify', { reference: payment.reference })).status).toBe(404);
  });

  test('tiny dollar card payments are refused before Stripe is asked', async () => {
    if (feeIn(paidPrice(), 'USD') >= 0.5) return; // this environment's prices are never that low
    const q = await openQuiz({ pricePoints: paidPrice() });
    const res = await as(await contestant()).post(`/classes/${q.id}/register`, { method: 'card', currency: 'USD' });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('refunds', () => {
  test('cancelling a quiz gives wallet money back at once and sends card money back through the gateway', async () => {
    const price = paidPrice();
    const q = await openQuiz({ pricePoints: price });
    const walletPlayer = await contestant('Wallet');
    const cardPlayer = await contestant('Card');
    const freeLoader = await contestant('Twice'); // pays by card twice: the second payment is refunded

    await setBalance(walletPlayer, 20);
    expect((await as(walletPlayer).post(`/classes/${q.id}/register`, { method: 'wallet', currency: 'USD' })).status).toBe(200);

    const pay = async (person) => {
      expect((await as(person).post(`/classes/${q.id}/register`, { method: 'card', currency: 'NGN' })).status).toBe(200);
      const payments = await paymentsOf(q.id, person.id);
      const payment = payments[payments.length - 1];
      markPaid(payment.reference);
      const hook = paystackWebhook({ reference: payment.reference, amountNaira: feeIn(price, 'NGN'), metadata: openedCheckout(payment.reference).metadata });
      expect((await deliver('paystack', hook)).status).toBe(200);
      return payment;
    };
    await pay(cardPlayer);

    // Two checkouts open at once, both paid: one place, one refund.
    expect((await as(freeLoader).post(`/classes/${q.id}/register`, { method: 'card', currency: 'NGN' })).status).toBe(200);
    const [firstTry] = await paymentsOf(q.id, freeLoader.id);
    const secondTry = await pay(freeLoader);
    markPaid(firstTry.reference);
    const late = paystackWebhook({ reference: firstTry.reference, amountNaira: feeIn(price, 'NGN'), metadata: openedCheckout(firstTry.reference).metadata });
    expect((await deliver('paystack', late)).status).toBe(200);
    const twice = await paymentsOf(q.id, freeLoader.id);
    expect(twice.find((p) => p.id === secondTry.id).status).toBe('paid');
    expect(twice.find((p) => p.id === firstTry.id)).toMatchObject({ status: 'refund_pending', refund_reason: 'duplicate' });

    // Cancel: wallet back now, cards queued.
    const cancelled = await as(manager).post(`/admin/classes/${q.id}/cancel`, { reason: 'Host is unwell.' });
    expect(cancelled.status).toBe(200);
    expect(await balance(walletPlayer.id, 'USD')).toBeCloseTo(20, 2);
    const rows = await ledger(walletPlayer.id, 'USD');
    expect(rows[rows.length - 1]).toMatchObject({ type: 'transfer_in', amount: feeIn(price, 'USD') });
    expect(rows[rows.length - 1].reference).toMatch(/^LQREGREF-/);
    expect((await as(cardPlayer).get(`/public/classes/${q.id}`)).body.data.registration.status).toBe('cancelled');

    // The minute sweep sends every card refund to Paystack. Paystack accepts it as
    // "pending" and finishes later, so it is checked again in 30 minutes.
    const cardIds = [(await paymentsOf(q.id, cardPlayer.id))[0].id, ...twice.map((p) => p.id)];
    const allSent = async () =>
      (await query("SELECT COUNT(*)::int AS n FROM live_quiz_payments WHERE id = ANY($1) AND status IN ('refund_sent', 'refunded')", [cardIds])).rows[0].n ===
      cardIds.length;
    expect(await eventually(allSent)).toBe(true);
    const references = (await query('SELECT reference FROM live_quiz_payments WHERE id = ANY($1)', [cardIds])).rows.map((r) => r.reference);
    // Only this quiz's refunds: the shared test database may hold older ones the sweep also retries.
    const ours = calls.filter((c) => c.method === 'POST' && c.path === '/refund' && references.includes(c.body.transaction));
    expect(ours.map((c) => c.body.transaction).sort()).toEqual([...references].sort()); // each once, none for the wallet
    // Live payments are refunded with the live key.
    expect(new Set(ours.map((c) => c.key))).toEqual(new Set([testConfig.keys.paystackLive]));

    // When Paystack finishes, the next check marks them refunded.
    await query("UPDATE live_quiz_payments SET next_attempt_at = NOW() WHERE id = ANY($1) AND status = 'refund_sent'", [cardIds]);
    const allRefunded = async () =>
      (await query("SELECT COUNT(*)::int AS n FROM live_quiz_payments WHERE id = ANY($1) AND status = 'refunded'", [cardIds])).rows[0].n === cardIds.length;
    expect(await eventually(allRefunded)).toBe(true);

    const staffView = (await as(reader).get(`/admin/classes/${q.id}`)).body.data.registrations;
    expect(staffView.refunds.filter((r) => r.status === 'refunded')).toHaveLength(4);
  }, 200_000);

  test('a refused refund can be tried again by staff who manage quiz classes', async () => {
    const q = await openQuiz({ pricePoints: paidPrice() });
    const player = await contestant();
    expect((await as(player).post(`/classes/${q.id}/register`, { method: 'card', currency: 'NGN' })).status).toBe(200);
    const [payment] = await paymentsOf(q.id, player.id);
    await query("UPDATE live_quiz_payments SET status = 'refund_failed', refund_reason = 'cancelled', paid_at = NOW(), last_error = 'Refused' WHERE id = $1", [payment.id]);

    const listed = (await as(reader).get(`/admin/classes/${q.id}`)).body.data.registrations.refunds;
    expect(listed).toEqual([expect.objectContaining({ id: payment.id, status: 'refund_failed', error: 'Refused' })]);

    expect((await as(reader).post(`/admin/payments/${payment.id}/retry-refund`)).status).toBe(403);
    const retried = await as(manager).post(`/admin/payments/${payment.id}/retry-refund`);
    expect(retried.status).toBe(200);
    expect((await paymentsOf(q.id, player.id))[0]).toMatchObject({ status: expect.stringMatching(/^refund_(pending|sent)$|^refunded$/), refund_attempts: 0 });
    expect((await as(manager).post(`/admin/payments/${payment.id}/retry-refund`)).status).toBe(409);
    expect((await as(manager).post('/admin/payments/not-a-uuid/retry-refund')).status).toBe(404);
  });

  test('a gateway that refuses five times leaves the refund for staff', async () => {
    behaviour.paystackRefund = 'refuse';
    const q = await openQuiz({ pricePoints: paidPrice() });
    const player = await contestant();
    expect((await as(player).post(`/classes/${q.id}/register`, { method: 'card', currency: 'NGN' })).status).toBe(200);
    const [payment] = await paymentsOf(q.id, player.id);
    // Four refusals already; the next one is the last.
    await query(
      "UPDATE live_quiz_payments SET status = 'refund_pending', refund_reason = 'cancelled', paid_at = NOW(), refund_attempts = 4, next_attempt_at = NOW() WHERE id = $1",
      [payment.id]
    );
    expect(await eventually(async () => (await paymentsOf(q.id, player.id))[0].status === 'refund_failed')).toBe(true);
    expect((await paymentsOf(q.id, player.id))[0].refund_attempts).toBe(5);
  }, 100_000);
});

describe('reminders', () => {
  test('people who registered earlier get a reminder shortly before the start, once', async () => {
    const q = await openQuiz();
    const player = await contestant();
    expect((await as(player).post(`/classes/${q.id}/register`)).status).toBe(200);
    await query("UPDATE live_quiz_registrations SET confirmed_at = NOW() - interval '1 hour' WHERE episode_id = $1", [q.id]);
    await query("UPDATE live_quiz_episodes SET starts_at = NOW() + interval '10 minutes' WHERE id = $1", [q.id]);

    const reminded = async () => (await query('SELECT reminded_soon_at FROM live_quiz_registrations WHERE episode_id = $1', [q.id])).rows[0].reminded_soon_at;
    expect(await eventually(async () => Boolean(await reminded()))).toBe(true);
    const first = await reminded();
    expect((await query('SELECT reminded_day_at FROM live_quiz_registrations WHERE episode_id = $1', [q.id])).rows[0].reminded_day_at).toBeNull();
    await new Promise((r) => setTimeout(r, 3000));
    expect(await reminded()).toEqual(first);
  }, 100_000);

  test('moving the start time resets the reminders', async () => {
    const q = await openQuiz();
    expect((await as(await contestant()).post(`/classes/${q.id}/register`)).status).toBe(200);
    await query('UPDATE live_quiz_registrations SET reminded_day_at = NOW() WHERE episode_id = $1', [q.id]);
    const current = (await as(host).get(`/classes/${q.id}`)).body.data;
    const moved = await as(host).put(`/classes/${q.id}`, { ...quiz({ startsAt: inHours(config.limits.noticeHours + 96) }), version: current.version });
    expect(moved.status).toBe(200);
    expect(moved.body.data.status).toBe('open');
    expect((await query('SELECT reminded_day_at FROM live_quiz_registrations WHERE episode_id = $1', [q.id])).rows[0].reminded_day_at).toBeNull();
  });

  test('an approved quiz with contestants cannot shrink below them', async () => {
    const q = await openQuiz();
    for (let i = 0; i < 3; i += 1) expect((await as(await contestant()).post(`/classes/${q.id}/register`)).status).toBe(200);
    const current = (await as(host).get(`/classes/${q.id}`)).body.data;
    const res = await as(host).put(`/classes/${q.id}`, { ...quiz({ maxContestants: 2 }), version: current.version });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('maxContestants');
    const fine = await as(host).put(`/classes/${q.id}`, { ...quiz({ maxContestants: 3 }), version: current.version });
    expect(fine.status).toBe(200);
  });

  test('once someone has registered, the price and content are locked', async () => {
    const q = await openQuiz();
    expect((await as(await contestant()).post(`/classes/${q.id}/register`)).status).toBe(200);
    const current = (await as(host).get(`/classes/${q.id}`)).body.data;
    const priced = await as(host).put(`/classes/${q.id}`, { ...quiz({ pricePoints: paidPrice() }), version: current.version });
    expect(priced.status).toBe(409);
    expect(priced.body.message).toMatch(/1 person has registered/);
    const after = (await as(host).get(`/classes/${q.id}`)).body.data;
    expect(after.status).toBe('open');
    expect(after.pricePoints).toBe(0);
  });
});
