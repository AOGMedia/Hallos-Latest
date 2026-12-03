/**
 * The featured event (/events), end to end: staff set the price and open or
 * close registration in the admin; people register and pay through Paystack
 * (the local fake); staff see the registration, its payment and the export.
 */
const { RUN, api, makeUser, makeStaff, getSuperAdmin, query, closeDb } = require('./helpers/client');
const { startFakeGateways, stopFakeGateways, resetFakeGateways, calls, paystackWebhook, deliver } = require('./helpers/fakeGateways');

let root;
let eventStaff; // can edit the event and see registrations and payments
let original; // the event content before these tests, put back afterwards

const form = (email) => ({
  firstName: 'Ada',
  lastName: 'Event',
  email,
  phoneNumber: '+2348000000000',
  location: 'Enugu',
  talent: 'Design',
});

async function setEvent(changes) {
  const current = await api('GET', '/api/admin/event', { token: eventStaff.token });
  expect(current.status).toBe(200);
  const saved = await api('PUT', '/api/admin/event', { token: eventStaff.token, body: { content: { ...current.body.data.content, ...changes } } });
  if (saved.status !== 200) throw new Error(`Saving the event failed (${saved.status}): ${saved.text}`);
  return saved.body.data.content;
}

beforeAll(async () => {
  await startFakeGateways();
  root = await getSuperAdmin();
  const permissions = await api('GET', '/api/staff/permissions', { token: root.token });
  const all = permissions.body.data.flatMap((g) => g.permissions.map((p) => p.code));
  eventStaff = await makeStaff(all.filter((code) => /^(events?|payments)\./.test(code)), { firstname: 'Events' });
  original = (await api('GET', '/api/admin/event', { token: eventStaff.token })).body.data.content;
});
afterAll(async () => {
  if (original) await api('PUT', '/api/admin/event', { token: eventStaff.token, body: { content: original } });
  await stopFakeGateways();
  await closeDb();
});
beforeEach(resetFakeGateways);

test('the price set in the admin is what the site shows and what Paystack is asked to charge', async () => {
  await setEvent({ price: 4500, registrationOpen: true });
  const page = await api('GET', '/api/events/featured');
  expect(page.status).toBe(200);
  expect(page.body.data).toMatchObject({ price: 4500, registrationOpen: true });

  const person = await makeUser({ firstname: 'Attendee' });
  const email = `attendee.${RUN}@integration.test`;
  const res = await api('POST', '/api/campaigns/register', { token: person.token, body: form(email) });
  expect(res.status).toBe(200);
  expect(res.body.authorizationUrl).toMatch(/^https:\/\/checkout\.fake\//);

  const init = calls.filter((c) => c.path === '/transaction/initialize');
  expect(init).toHaveLength(1);
  expect(init[0].body).toMatchObject({ amount: 450000, currency: 'NGN', email, reference: res.body.reference });
  expect(init[0].body.metadata.type).toBe('campaign_registration');

  // Pending until Paystack confirms, and linked to the signed-in account.
  const { rows } = await query('SELECT payment_status, amount, user_id FROM campaign_registrations WHERE payment_reference = $1', [res.body.reference]);
  expect(rows).toEqual([{ payment_status: 'pending', amount: expect.anything(), user_id: person.id }]);
  expect(Number(rows[0].amount)).toBe(4500);

  // Paystack confirms the payment.
  const paid = await deliver('paystack', paystackWebhook({ reference: res.body.reference, amountNaira: 4500, email, metadata: init[0].body.metadata }));
  expect(paid.status).toBe(200);
  const after = await query('SELECT payment_status FROM campaign_registrations WHERE payment_reference = $1', [res.body.reference]);
  expect(after.rows[0].payment_status).toBe('completed');

  // Staff see it in the registrations, the export and the payments list.
  const list = await api('GET', `/api/admin/event/registrations?search=${encodeURIComponent(email)}`, { token: eventStaff.token });
  expect(list.status).toBe(200);
  expect(list.body.data.items).toEqual([expect.objectContaining({ email, paymentStatus: 'completed', amount: 4500 })]);

  const csv = await api('GET', `/api/admin/event/registrations/export?search=${encodeURIComponent(email)}`, { token: eventStaff.token });
  expect(csv.status).toBe(200);
  expect(csv.text).toContain(email);
  expect(csv.text).toContain(res.body.reference);

  const payments = await api('GET', `/api/admin/payments?search=${encodeURIComponent(email)}`, { token: eventStaff.token });
  expect(payments.status).toBe(200);
  expect(payments.body.data.items).toEqual([
    expect.objectContaining({ source: 'event', reference: res.body.reference, amount: 4500, status: 'completed', buyer: expect.objectContaining({ id: person.id, email }) }),
  ]);

  // The same email can't register and pay twice.
  const again = await api('POST', '/api/campaigns/register', { body: form(email) });
  expect(again.status).toBe(409);
});

test('a price change applies to new registrations only', async () => {
  await setEvent({ price: 3000, registrationOpen: true });
  const first = await api('POST', '/api/campaigns/register', { body: form(`early.${RUN}@integration.test`) });
  expect(first.status).toBe(200);

  await setEvent({ price: 6000 });
  const second = await api('POST', '/api/campaigns/register', { body: form(`late.${RUN}@integration.test`) });
  expect(second.status).toBe(200);

  const amounts = await query('SELECT payment_reference, amount FROM campaign_registrations WHERE payment_reference IN ($1, $2)', [first.body.reference, second.body.reference]);
  const byRef = Object.fromEntries(amounts.rows.map((r) => [r.payment_reference, Number(r.amount)]));
  expect(byRef).toEqual({ [first.body.reference]: 3000, [second.body.reference]: 6000 });
});

test('closed registration refuses new sign-ups and never contacts Paystack', async () => {
  await setEvent({ registrationOpen: false });
  expect((await api('GET', '/api/events/featured')).body.data.registrationOpen).toBe(false);

  const res = await api('POST', '/api/campaigns/register', { body: form(`closed.${RUN}@integration.test`) });
  expect(res.status).toBe(403);
  expect(res.body.registrationClosed).toBe(true);
  expect(calls).toHaveLength(0);

  await setEvent({ registrationOpen: true });
});

test('a price outside the allowed range is refused', async () => {
  const current = await api('GET', '/api/admin/event', { token: eventStaff.token });
  const res = await api('PUT', '/api/admin/event', { token: eventStaff.token, body: { content: { ...current.body.data.content, price: 5 } } });
  expect(res.status).toBe(400);
  expect(res.body.field).toBe('Price');
});

test('ordinary users cannot change the event or read registrations', async () => {
  const person = await makeUser();
  expect((await api('PUT', '/api/admin/event', { token: person.token, body: { content: original } })).status).toBe(403);
  expect((await api('GET', '/api/admin/event/registrations', { token: person.token })).status).toBe(403);
  expect((await api('GET', '/api/admin/event/registrations/export', { token: person.token })).status).toBe(403);
});
