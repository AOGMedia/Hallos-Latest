/**
 * Signing in, end to end, against the real server: ordinary accounts,
 * suspensions, and staff logins (made by a super admin, admin app only).
 */
const { RUN, PASSWORD, api, makeUser, getSuperAdmin, closeDb } = require('./helpers/client');

const ADMIN_APP = { 'X-Hallos-Client': 'admin', Origin: 'http://localhost:3101' };
const login = (email, password, headers = {}) => api('POST', '/auth/login', { body: { email, password }, headers });

afterAll(closeDb);

describe('ordinary accounts', () => {
  let user;
  beforeAll(async () => {
    user = await makeUser({ firstname: 'Signin' });
  });

  test('the right password signs in, and the token works', async () => {
    const res = await login(user.email, PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body.token).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ id: user.id, email: user.email, role: 'viewer' });
    const me = await api('GET', '/auth/me', { token: res.body.token });
    expect(me.status).toBe(200);
  });

  test('a wrong password is refused with 400 (the app treats 401 as signed out)', async () => {
    const res = await login(user.email, 'not-the-password');
    expect(res.status).toBe(400);
    expect(res.body.token).toBeUndefined();
  });

  test('an unknown email is refused the same way', async () => {
    const res = await login(`nobody.${RUN}@integration.test`, PASSWORD);
    expect(res.status).toBe(400);
  });

  test('no token, or a forged one, is 401', async () => {
    expect((await api('GET', '/auth/me')).status).toBe(401);
    expect((await api('GET', '/auth/me', { token: 'not.a.token' })).status).toBe(401);
  });

  test('a suspended account is refused at once, and works again when lifted', async () => {
    const root = await getSuperAdmin();
    const person = await makeUser({ firstname: 'Suspend' });

    const suspended = await api('POST', `/api/admin/users/${person.id}/suspend`, { token: root.token, body: { reason: 'integration test' } });
    expect(suspended.status).toBeLessThan(300);
    expect((await api('GET', '/auth/me', { token: person.token })).status).toBe(403);
    expect((await login(person.email, PASSWORD)).status).toBe(403);

    const lifted = await api('POST', `/api/admin/users/${person.id}/unsuspend`, { token: root.token, body: { reason: 'integration test' } });
    expect(lifted.status).toBeLessThan(300);
    expect((await api('GET', '/auth/me', { token: person.token })).status).toBe(200);
    expect((await login(person.email, PASSWORD)).status).toBe(200);
  });
});

describe('sign-up on a shared network (school Wi-Fi, carriers)', () => {
  test('refused attempts and repeat taps never use up the network\'s limit', async () => {
    const existing = await makeUser({ firstname: 'Shared' });
    const start = (email) =>
      api('POST', '/auth/signup/start', {
        body: { firstname: 'A', lastname: 'B', email, password: 'secret123', confirmPassword: 'secret123' },
      });
    // Before: the 21st tap from one network was refused for 15 minutes.
    for (let i = 0; i < 25; i++) {
      const res = await start(existing.email);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('EMAIL_IN_USE');
    }
  });
});

describe('staff logins', () => {
  let root;
  let roleId;
  let staff; // { id, email, password }

  beforeAll(async () => {
    root = await getSuperAdmin();
    const role = await api('POST', '/api/staff/roles', {
      token: root.token,
      body: { name: `Signin role ${RUN}`, description: 'integration test', permissions: ['dashboard.view'] },
    });
    expect(role.status).toBe(201);
    roleId = role.body.data.id;
  });

  test('only a super admin can make one', async () => {
    const viewer = await makeUser();
    const body = { email: `blocked.${RUN}@integration.test`, firstname: 'No', lastname: 'Access', roleId };
    expect((await api('POST', '/api/staff/logins', { token: viewer.token, body })).status).toBe(403);
    expect((await api('POST', '/api/staff/logins', { body })).status).toBe(401);
  });

  test('a super admin makes one with a generated password', async () => {
    const email = `staff.${RUN}@integration.test`;
    const res = await api('POST', '/api/staff/logins', {
      token: root.token,
      body: { email, firstname: 'Desk', lastname: 'Staff', roleId },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.password).toMatch(/^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/);
    staff = { id: res.body.data.member.id, email, password: res.body.data.password };
  });

  test('the same email cannot be used twice', async () => {
    const res = await api('POST', '/api/staff/logins', {
      token: root.token,
      body: { email: staff.email, firstname: 'Again', lastname: 'Staff', roleId },
    });
    expect(res.status).toBe(409);
  });

  test('it signs in from the admin app only', async () => {
    const fromAdmin = await login(staff.email, staff.password, ADMIN_APP);
    expect(fromAdmin.status).toBe(200);
    expect((await api('GET', '/api/staff/me', { token: fromAdmin.body.token })).status).toBe(200);

    // The site and the mobile app send no admin header.
    const fromSite = await login(staff.email, staff.password);
    expect(fromSite.status).toBe(403);
    expect(fromSite.body.code).toBe('STAFF_ONLY_LOGIN');

    // The site's pages adding the admin header: refused (browsers can't fake Origin).
    const fromSitePage = await login(staff.email, staff.password, { 'X-Hallos-Client': 'admin', Origin: 'http://localhost:8080' });
    expect(fromSitePage.status).toBe(403);
    expect(fromSitePage.body.code).toBe('STAFF_ONLY_LOGIN');

    // Any other website is stopped earlier, by CORS, and never gets a token.
    const elsewhere = await login(staff.email, staff.password, { 'X-Hallos-Client': 'admin', Origin: 'https://elsewhere.example' });
    expect(elsewhere.status).not.toBe(200);
    expect(elsewhere.body?.token).toBeUndefined();
  });

  test('a password reset ends earlier sign-ins and the old password', async () => {
    const before = await login(staff.email, staff.password, ADMIN_APP);
    expect(before.status).toBe(200);

    const reset = await api('POST', `/api/staff/members/${staff.id}/password`, { token: root.token, body: {} });
    expect(reset.status).toBe(200);
    const newPassword = reset.body.data.password;
    expect(newPassword).not.toBe(staff.password);

    const old = await api('GET', '/api/staff/me', { token: before.body.token });
    expect(old.status).toBe(401);
    expect(old.body.code).toBe('SESSION_ENDED');
    expect((await login(staff.email, staff.password, ADMIN_APP)).status).toBe(400);

    const after = await login(staff.email, newPassword, ADMIN_APP);
    expect(after.status).toBe(200);
    expect((await api('GET', '/api/staff/me', { token: after.body.token })).status).toBe(200);
    staff.password = newPassword;
  });

  test('turning it off signs it out and blocks sign-in; turning it on lets it back', async () => {
    const session = await login(staff.email, staff.password, ADMIN_APP);
    expect(session.status).toBe(200);

    const off = await api('PUT', `/api/staff/members/${staff.id}/active`, { token: root.token, body: { active: false } });
    expect(off.status).toBe(200);
    expect((await api('GET', '/api/staff/me', { token: session.body.token })).status).toBe(401);
    const blocked = await login(staff.email, staff.password, ADMIN_APP);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('STAFF_LOGIN_OFF');

    const on = await api('PUT', `/api/staff/members/${staff.id}/active`, { token: root.token, body: { active: true } });
    expect(on.status).toBe(200);
    // The session from before stays ended; a new sign-in works.
    expect((await api('GET', '/api/staff/me', { token: session.body.token })).status).toBe(401);
    expect((await login(staff.email, staff.password, ADMIN_APP)).status).toBe(200);
  });

  test('a super admin can change its name and email', async () => {
    const email = `staff.renamed.${RUN}@integration.test`;
    const res = await api('PUT', `/api/staff/members/${staff.id}/details`, {
      token: root.token,
      body: { email, firstname: 'Front', lastname: 'Desk' },
    });
    expect(res.status).toBe(200);
    expect((await login(email, staff.password, ADMIN_APP)).status).toBe(200);
    expect((await login(staff.email, staff.password, ADMIN_APP)).status).toBe(400);
    staff.email = email;
  });

  test('it cannot be removed (only turned off), so its history stays', async () => {
    const res = await api('DELETE', `/api/staff/members/${staff.id}`, { token: root.token });
    expect(res.status).toBe(400);
  });

  test('staff cannot manage staff logins, whatever their role', async () => {
    const session = await login(staff.email, staff.password, ADMIN_APP);
    const res = await api('POST', `/api/staff/members/${staff.id}/password`, { token: session.body.token, body: {} });
    expect(res.status).toBe(403);
  });
});
