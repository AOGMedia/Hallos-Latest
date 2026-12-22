/**
 * The marketplace, end to end against the real server and database: a store
 * applies and staff approve it, buyers pay from their wallet, the money is held
 * until the buyer confirms (or staff decide), and every wallet movement is
 * checked against the ledger.
 *
 * The marketplace starts switched off (staff only), so buyers and sellers here
 * are staff with an unrelated permission. Nothing here turns the switch on.
 */
const { RUN, api, query, makeUser, makeStaff, balance, ledger, closeDb } = require('./helpers/client');
const { config: testConfig } = require('./helpers/config');

const BASE = '/api/marketplace';
const ADMIN = '/api/admin/marketplace';
let seller;
let buyer;
let reviewer; // marketplace.view + marketplace.sellers
let judge; // marketplace.view + marketplace.disputes
let viewer; // marketplace.view only
let store;
let offer;
const PHOTO = 'https://images.example.com/integration-photo.webp';

let keyCount = 0;
const key = () => `it-${RUN}-${(keyCount += 1)}`;

const as = (person) => ({
  get: (path) => api('GET', BASE + path, { token: person?.token }),
  post: (path, body, idem) => api('POST', BASE + path, { token: person.token, body: body ?? {}, headers: idem ? { 'Idempotency-Key': idem } : {} }),
  patch: (path, body) => api('PATCH', BASE + path, { token: person.token, body }),
  del: (path) => api('DELETE', BASE + path, { token: person.token }),
  adminGet: (path) => api('GET', ADMIN + path, { token: person?.token }),
  adminPost: (path, body, idem) => api('POST', ADMIN + path, { token: person?.token, body: body ?? {}, headers: idem ? { 'Idempotency-Key': idem } : {} }),
});

/** Sets a wallet's available balance (in major units) straight in the database. */
async function setBalance(user, currency, amount) {
  await query(
    `INSERT INTO wallet_accounts (id, user_id, currency, balance_available, balance_pending, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 0, NOW(), NOW())
     ON CONFLICT (user_id, currency) DO UPDATE SET balance_available = EXCLUDED.balance_available`,
    [user.id, currency, Math.round(amount * 100)]
  );
}

const waitFor = async (check, ms = 75_000) => {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 1000));
  }
};

async function buy(person, quantity = 1, idem = key()) {
  const res = await as(person).post(`/offers/${offer.id}/checkout`, { quantity }, idem);
  return res;
}

beforeAll(async () => {
  seller = await makeStaff(['audit.view'], { firstname: 'Seller' });
  buyer = await makeStaff(['audit.view'], { firstname: 'Buyer' });
  reviewer = await makeStaff(['marketplace.view', 'marketplace.sellers']);
  judge = await makeStaff(['marketplace.view', 'marketplace.disputes'], { firstname: 'Judge' });
  viewer = await makeStaff(['marketplace.view']);
});

afterAll(closeDb);

describe('opening a store', () => {
  test('visitors see it closed and empty; staff see it open', async () => {
    const visitor = await as(null).get('/config');
    expect(visitor.status).toBe(200);
    expect(visitor.body.data.enabled).toBe(false);
    expect(visitor.body.data.seller).toBeNull();
    expect(visitor.body.data.commissionPercent).toBe(5);
    expect(visitor.body.data.timings.deliverDays).toEqual({ digital: 1, service: 3, physical: 7 });
    expect((await as(null).get('/public/offers')).body.data.items).toEqual([]);
    expect((await as(seller).get('/config')).body.data.enabled).toBe(true);
  });

  test('ordinary users can’t apply while it’s closed', async () => {
    const user = await makeUser();
    const res = await as(user).post('/vendor/apply', { displayName: 'Closed shop', country: 'NG' });
    expect(res.status).toBe(403);
  });

  test('a seller applies, and can only save drafts until approved', async () => {
    expect((await as(seller).get('/vendor')).status).toBe(404);
    const bad = await as(seller).post('/vendor/apply', { displayName: 'x', country: 'ZZ' });
    expect(bad.status).toBe(422);
    const res = await as(seller).post('/vendor/apply', { displayName: `Lagos Prints ${RUN}`, country: 'NG', description: 'Prints and posters.' });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('pending');
    expect(res.body.data.payouts).toEqual({ ready: true, action: null });
    store = res.body.data;
    expect((await as(seller).post('/vendor/apply', { displayName: 'Again', country: 'NG' })).status).toBe(409);

    const published = await as(seller).post('/vendor/offers', { title: 'Poster', description: 'A2 print', type: 'physical', priceMinor: 250000, currency: 'NGN', stock: 5, images: [PHOTO], active: true });
    expect(published.status).toBe(403);
    const draft = await as(seller).post('/vendor/offers', { title: 'Poster', description: 'A2 print', type: 'physical', priceMinor: 250000, currency: 'NGN', stock: 5, images: [], active: false });
    expect(draft.status).toBe(201);
    offer = draft.body.data;
  });

  test('staff need marketplace.sellers to approve; a second approval is a 409', async () => {
    const list = await as(viewer).adminGet('/stores?status=pending&limit=50');
    expect(list.status).toBe(200);
    expect(list.body.data.stores.some((s) => s.id === store.id)).toBe(true);
    expect((await as(viewer).adminGet('/stores/counts')).body.data.pending).toBeGreaterThanOrEqual(1);
    expect((await as(viewer).adminPost(`/stores/${store.id}/approve`)).status).toBe(403);
    expect((await as(buyer).adminGet('/stores')).status).toBe(403);
    expect((await as(null).adminGet('/stores')).status).toBe(401);

    expect((await as(reviewer).adminPost(`/stores/${store.id}/approve`)).status).toBe(200);
    expect((await as(reviewer).adminPost(`/stores/${store.id}/approve`)).status).toBe(409);
    const detail = await as(viewer).adminGet(`/stores/${store.id}`);
    expect(detail.body.data.status).toBe('approved');
    expect(detail.body.data.history.map((h) => h.action)).toEqual(['approved', 'applied']);
    expect((await as(viewer).adminGet('/stores/not-a-uuid')).status).toBe(404);
  });

  test('publishing needs a photo; then it shows up for staff', async () => {
    expect((await as(seller).patch(`/vendor/offers/${offer.id}`, { active: true })).status).toBe(422);
    const res = await as(seller).patch(`/vendor/offers/${offer.id}`, { images: [PHOTO], active: true });
    expect(res.status).toBe(200);
    expect(res.body.data.active).toBe(true);
    const found = await as(buyer).get(`/public/offers?q=${encodeURIComponent('Poster')}`);
    expect(found.body.data.items.some((o) => o.id === offer.id)).toBe(true);
    const page = await as(buyer).get(`/public/offers/${offer.id}`);
    expect(page.body.data.purchase).toEqual({ canBuy: true, reason: null, maxQuantity: 5 });
    expect((await as(seller).get(`/public/offers/${offer.id}`)).body.data.purchase.reason).toBe('own_offer');
    expect((await as(buyer).get(`/public/stores/${store.store.slug}`)).body.data.offers).toHaveLength(1);
  });
});

describe('buying with the wallet', () => {
  test('a short wallet is a 402 with the shortfall, and nothing moves', async () => {
    await setBalance(buyer, 'NGN', 1000);
    const res = await buy(buyer, 1);
    expect(res.status).toBe(402);
    expect(res.body.details).toEqual({ amountMinor: 250000, balanceMinor: 100000, shortfallMinor: 150000, currency: 'NGN' });
    expect(await balance(buyer.id, 'NGN')).toBe(1000);
  });

  test('own offer is a 403, a missing key is a 400, too many is a 409', async () => {
    expect((await buy(seller)).status).toBe(403);
    expect((await as(buyer).post(`/offers/${offer.id}/checkout`, { quantity: 1 })).status).toBe(400);
    await setBalance(buyer, 'NGN', 100000);
    expect((await buy(buyer, 6)).status).toBe(409); // only 5 in stock
    expect((await buy(buyer, 11)).status).toBe(422); // over the per-order maximum (10)
  });

  test('paying holds the money; the same checkout sent again pays once', async () => {
    await setBalance(buyer, 'NGN', 10000);
    const idem = key();
    const first = await buy(buyer, 2, idem);
    expect(first.status).toBe(201);
    expect(first.body.data.status).toBe('paid');
    const order = first.body.data.order;
    expect(order).toMatchObject({ stage: 'to_deliver', grossMinor: 500000, sellerNetMinor: 475000, quantity: 2, currency: 'NGN' });
    expect(order.escrow.state).toBe('held');
    expect(order.reference).toMatch(/^MKT-[2-9A-HJ-NP-Z]{6}$/);

    const again = await buy(buyer, 2, idem);
    expect(again.body.data.order.id).toBe(order.id);
    expect(await balance(buyer.id, 'NGN')).toBe(5000);
    const rows = (await ledger(buyer.id, 'NGN')).filter((r) => r.reference === `MKTPAY-${order.id}`);
    expect(rows).toEqual([{ type: 'transfer_out', amount: 5000, reference: `MKTPAY-${order.id}`, status: 'completed' }]);
    expect((await as(buyer).get(`/public/offers/${offer.id}`)).body.data.stock).toBe(3);
  });
});

describe('an order from paid to released', () => {
  let order;
  beforeAll(async () => {
    await setBalance(buyer, 'NGN', 2500);
    order = (await buy(buyer, 1)).body.data.order;
  });

  test('the seller ships, then marks it delivered; only the seller can', async () => {
    expect((await as(buyer).post(`/vendor/orders/${order.id}/deliver`, { action: 'ship' })).status).toBe(404);
    expect((await as(buyer).post(`/orders/${order.id}/confirm`, {}, key())).status).toBe(409); // not delivered yet
    const shipped = await as(seller).post(`/vendor/orders/${order.id}/deliver`, { action: 'ship', tracking: 'GIG123', note: null });
    expect(shipped.status).toBe(200);
    expect(shipped.body.data.stage).toBe('shipped');
    expect(shipped.body.data.buyer.name).toBe('Buyer I.');
    const delivered = await as(seller).post(`/vendor/orders/${order.id}/deliver`, { action: 'deliver', note: 'Enjoy' });
    expect(delivered.body.data.stage).toBe('delivered');
    expect(delivered.body.data.delivery.confirmBy).toBeTruthy();
  });

  test('confirming releases the money minus 5% to the seller, once', async () => {
    const before = await balance(seller.id, 'NGN');
    const idem = key();
    const res = await as(buyer).post(`/orders/${order.id}/confirm`, { stars: 5, tags: ['As described'], comment: 'Lovely print' }, idem);
    expect(res.status).toBe(200);
    expect(res.body.data.stage).toBe('complete');
    expect(res.body.data.escrow).toMatchObject({ state: 'released', feeMinor: 12500, releasedMinor: 250000, refundedMinor: 0 });
    expect((await as(buyer).post(`/orders/${order.id}/confirm`, {}, idem)).status).toBe(200); // a retry changes nothing
    expect(await balance(seller.id, 'NGN')).toBe(before + 2375);
    const rows = (await ledger(seller.id, 'NGN')).filter((r) => r.reference === `MKTREL-${order.id}`);
    expect(rows).toEqual([{ type: 'transfer_in', amount: 2375, reference: `MKTREL-${order.id}`, status: 'completed' }]);
    const money = await query('SELECT kind, amount_minor::int AS amount FROM marketplace_money WHERE order_id = $1 ORDER BY kind', [order.id]);
    // What was held = what the seller got + the fee (+ any refund).
    expect(money.rows).toEqual([{ kind: 'fee', amount: 12500 }, { kind: 'hold', amount: 250000 }, { kind: 'release', amount: 237500 }]);
  });

  test('the rating shows on the store and earnings add up', async () => {
    const page = await as(buyer).get(`/public/stores/${store.store.slug}`);
    expect(page.body.data.store.rating).toEqual({ average: 5, count: 1 });
    expect(page.body.data.reviews[0]).toMatchObject({ stars: 5, comment: 'Lovely print', buyerName: 'Buyer I.' });
    const earnings = (await as(seller).get('/vendor/earnings')).body.data;
    const ngn = earnings.totals.find((t) => t.currency === 'NGN');
    expect(ngn.releasedMinor).toBe(237500);
    expect(ngn.feesMinor).toBe(12500);
    expect(ngn.held.to_deliver).toBe(475000); // the 2-poster order from before, after its fee
  });

  test('the buyer and seller get a bell notice', async () => {
    const unread = await waitFor(async () => {
      const res = await api('GET', '/api/inbox/unread-count', { token: seller.token });
      return res.body?.data?.unread > 0 ? res.body.data.unread : null;
    }, 10_000);
    expect(unread).toBeGreaterThan(0);
    const list = await api('GET', '/api/inbox', { token: seller.token });
    expect(list.body.data.items.some((n) => n.kind === 'marketplace.confirmed')).toBe(true);
    expect((await api('POST', '/api/inbox/read', { token: seller.token, body: {} })).status).toBe(200);
    expect((await api('GET', '/api/inbox/unread-count', { token: seller.token })).body.data.unread).toBe(0);
  });
});

describe('cancelling', () => {
  test('the seller cancels before delivery: full refund, stock back', async () => {
    await setBalance(buyer, 'NGN', 2500);
    const order = (await buy(buyer, 1)).body.data.order;
    const stockBefore = (await as(buyer).get(`/public/offers/${offer.id}`)).body.data.stock;
    expect((await as(seller).post(`/vendor/orders/${order.id}/cancel`, { reason: 'x' }, key())).status).toBe(422);
    const res = await as(seller).post(`/vendor/orders/${order.id}/cancel`, { reason: 'Out of paper' }, key());
    expect(res.status).toBe(200);
    expect(res.body.data.stage).toBe('cancelled');
    expect(await balance(buyer.id, 'NGN')).toBe(2500);
    expect((await as(buyer).get(`/public/offers/${offer.id}`)).body.data.stock).toBe(stockBefore + 1);
    expect((await ledger(buyer.id, 'NGN')).filter((r) => r.reference === `MKTREF-${order.id}`)).toHaveLength(1);
  });

  test('the buyer can only cancel once the seller is late', async () => {
    await setBalance(buyer, 'NGN', 2500);
    const order = (await buy(buyer, 1)).body.data.order;
    expect((await as(buyer).post(`/orders/${order.id}/cancel`, {}, key())).status).toBe(409);
    await query("UPDATE marketplace_orders SET deliver_by = NOW() - INTERVAL '1 hour' WHERE id = $1", [order.id]);
    const res = await as(buyer).post(`/orders/${order.id}/cancel`, {}, key());
    expect(res.status).toBe(200);
    expect(res.body.data.escrow.refundedMinor).toBe(250000);
    expect(await balance(buyer.id, 'NGN')).toBe(2500);
  });
});

describe('problems and staff decisions', () => {
  let order;
  beforeAll(async () => {
    await setBalance(buyer, 'NGN', 2500);
    order = (await buy(buyer, 1)).body.data.order;
    await as(seller).post(`/vendor/orders/${order.id}/deliver`, { action: 'deliver', note: null });
  });

  test('the buyer reports a problem; both sides can talk', async () => {
    expect((await as(buyer).post(`/orders/${order.id}/problem`, { reason: 'damaged', text: 'short' }, key())).status).toBe(422);
    const res = await as(buyer).post(`/orders/${order.id}/problem`, { reason: 'damaged', text: 'The corner was torn on arrival.', photos: [PHOTO] }, key());
    expect(res.status).toBe(200);
    expect(res.body.data.stage).toBe('problem');
    const reply = await as(seller).post(`/vendor/orders/${order.id}/messages`, { text: 'Sorry, I can send another.' });
    expect(reply.body.data.problem.messages.map((m) => m.from)).toEqual(['buyer', 'seller']);
  });

  test('unsettled after the reply time, the minute timer sends it to staff', async () => {
    await query("UPDATE marketplace_orders SET reply_by = NOW() - INTERVAL '1 minute' WHERE id = $1", [order.id]);
    await waitFor(async () => (await as(buyer).get(`/orders/${order.id}`)).body.data.stage === 'with_hallos');
    const list = await as(viewer).adminGet('/cases?view=problem&limit=50');
    const found = list.body.data.cases.find((c) => c.id === order.id);
    expect(found).toMatchObject({ kind: 'problem', reason: 'damaged', grossMinor: 250000, commissionPercent: 5, decision: null });
    expect(found.decideBy).toBeTruthy();
    const counts = (await as(viewer).adminGet('/cases/counts')).body.data;
    expect(counts.problem).toBeGreaterThanOrEqual(1);
    const detail = (await as(viewer).adminGet(`/cases/${order.id}`)).body.data;
    expect(detail.timeline.map((e) => e.kind)).toEqual(['paid', 'delivered', 'problem', 'window_ended']);
    expect(detail.messages).toHaveLength(2);
  });

  test('a split needs marketplace.disputes, pays both sides, and can’t happen twice', async () => {
    const body = { outcome: 'split', refundMinor: 100000, note: 'Torn corner: partial refund agreed.' };
    expect((await as(viewer).adminPost(`/cases/${order.id}/decide`, body, key())).status).toBe(403);
    expect((await as(judge).adminPost(`/cases/${order.id}/decide`, { ...body, note: 'short' }, key())).status).toBe(422);
    expect((await as(judge).adminPost(`/cases/${order.id}/decide`, { ...body, refundMinor: 250000 }, key())).status).toBe(422);
    const buyerBefore = await balance(buyer.id, 'NGN');
    const sellerBefore = await balance(seller.id, 'NGN');
    const res = await as(judge).adminPost(`/cases/${order.id}/decide`, body, key());
    expect(res.status).toBe(200);
    expect(await balance(buyer.id, 'NGN')).toBe(buyerBefore + 1000);
    expect(await balance(seller.id, 'NGN')).toBe(sellerBefore + 1425); // 1500 released, minus 75 fee
    expect((await as(judge).adminPost(`/cases/${order.id}/decide`, body, key())).status).toBe(409);
    const seen = (await as(buyer).get(`/orders/${order.id}`)).body.data;
    expect(seen.stage).toBe('refunded');
    expect(seen.decision).toMatchObject({ outcome: 'split', refundMinor: 100000, releaseMinor: 150000, note: body.note });
    const decided = (await as(viewer).adminGet('/cases?view=decided&limit=50')).body.data.cases.find((c) => c.id === order.id);
    expect(decided.decision).toMatchObject({ outcome: 'split', feeMinor: 7500, by: 'Judge Integration' });
  });
});

describe('suspending a store', () => {
  test('its offers go off sale and come back when reinstated', async () => {
    expect((await as(reviewer).adminPost(`/stores/${store.id}/suspend`, {})).status).toBe(422);
    expect((await as(reviewer).adminPost(`/stores/${store.id}/suspend`, { reason: 'Checking complaints' })).status).toBe(200);
    expect((await as(buyer).get(`/public/offers/${offer.id}`)).status).toBe(404);
    // A second buyer: the first has used up this minute's money actions (15 a minute per person).
    const other = await makeStaff(['audit.view'], { firstname: 'Other' });
    await setBalance(other, 'NGN', 2500);
    expect((await buy(other)).status).toBe(409);
    expect((await as(reviewer).adminPost(`/stores/${store.id}/reinstate`, { reason: 'All clear' })).status).toBe(200);
    expect((await as(buyer).get(`/public/offers/${offer.id}`)).status).toBe(200);
  });
});

describe('photos', () => {
  test('accepts a real image and refuses anything else', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
    const send = (bytes, name) => {
      const form = new FormData();
      form.append('image', new Blob([bytes]), name);
      return fetch(`${testConfig.baseUrl}${BASE}/uploads/image`, { method: 'POST', headers: { Authorization: `Bearer ${seller.token}` }, body: form });
    };
    const ok = await send(png, 'dot.png');
    expect(ok.status).toBe(201);
    expect((await ok.json()).data.url).toMatch(/\/uploads\/market-.+\.png$/);
    const fake = await send(Buffer.from('not an image'), 'evil.png');
    expect(fake.status).toBe(400);
  });
});
