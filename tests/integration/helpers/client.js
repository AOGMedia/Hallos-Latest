/**
 * Helpers the integration tests share: call the API, read the test database,
 * and make users and staff with exactly the permissions a test needs.
 * Every person gets a unique email per run, so runs never collide.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');
const { config, assertSafeDatabase } = require('./config');

const RUN = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
const PASSWORD = 'Passw0rd!integration';

let db = null;
async function query(sql, params) {
  if (!db) {
    assertSafeDatabase();
    const { host, port, user, password, name } = config.db;
    db = new Client({ host, port, user, password, database: name, ssl: { rejectUnauthorized: false } });
    await db.connect();
  }
  return db.query(sql, params);
}
async function closeDb() {
  if (db) await db.end().catch(() => {});
  db = null;
}

/** Calls the test server. Never throws on an HTTP error: returns { status, body }. */
async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(config.baseUrl + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON (e.g. a CSV or an HTML error page)
  }
  return { status: res.status, body: json, text };
}

/** A token the server accepts, as a real sign-in would give. */
const tokenFor = (user) => jwt.sign({ id: user.id, role: user.role }, config.jwtSecret, { expiresIn: '1h' });

let counter = 0;
/** A new account straight in the database. role: viewer (default), creator or admin (super admin). */
async function makeUser({ role = 'viewer', firstname = 'Test', email } = {}) {
  counter += 1;
  const address = email || `user${counter}.${RUN}@integration.test`;
  const hash = await bcrypt.hash(PASSWORD, 4);
  const { rows } = await query(
    `INSERT INTO "Users" (firstname, lastname, email, password, role, "createdAt", "updatedAt")
     VALUES ($1, 'Integration', $2, $3, $4, NOW(), NOW()) RETURNING id, email, role`,
    [firstname, address, hash, role]
  );
  const user = rows[0];
  return { ...user, token: tokenFor(user), password: PASSWORD };
}

let superAdmin = null;
async function getSuperAdmin() {
  if (!superAdmin) superAdmin = await makeUser({ role: 'admin', firstname: 'Root' });
  return superAdmin;
}

/** A staff member whose role has exactly these permissions (made through the real staff API). */
async function makeStaff(permissions, { firstname = 'Staff' } = {}) {
  const root = await getSuperAdmin();
  const person = await makeUser({ firstname });
  counter += 1;
  const role = await api('POST', '/api/staff/roles', {
    token: root.token,
    body: { name: `Role ${counter} ${RUN}`, description: 'integration test', permissions },
  });
  if (role.status !== 201) throw new Error(`Couldn't create role (${role.status}): ${role.text}`);
  const added = await api('POST', '/api/staff/members', { token: root.token, body: { email: person.email, roleId: role.body.data.id } });
  if (added.status >= 300) throw new Error(`Couldn't add staff member (${added.status}): ${added.text}`);
  return person;
}

module.exports = { RUN, PASSWORD, query, closeDb, api, tokenFor, makeUser, getSuperAdmin, makeStaff };
