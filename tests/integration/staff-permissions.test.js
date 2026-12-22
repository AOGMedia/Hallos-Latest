/**
 * Staff permissions, end to end, against the real server.
 *
 * For every rule in config/staffRouteAccess.js, and for every route that checks
 * a permission itself, this calls the real address and checks who gets in:
 *
 *  - staff holding that permission: let through (not 401/403),
 *  - staff holding an unrelated permission: 403,
 *  - an ordinary signed-in user: 403,
 *  - nobody signed in: 401,
 *  - a super admin: let through.
 *
 * "Let through" means the permission check passed; the route may still answer
 * 400/404/429 because the test sends a made-up id or an empty body. Nothing
 * here can reach a real person: the database is a throwaway one and email,
 * payments and storage are switched off (see helpers/server.js).
 *
 * Adding a rule to staffRouteAccess.js adds its checks here automatically.
 */
const {
  ADMIN_ROUTE_PERMISSIONS,
  ADMIN_DELEGATED_PATHS,
  COUPON_ROUTE_PERMISSIONS,
  COMMUNITY_ROUTE_PERMISSIONS,
  getEmailPortalPermission,
} = require('../../config/staffRouteAccess');
const { ALL_PERMISSIONS } = require('../../config/staffPermissions');
const { samplePaths, SAMPLE_ID } = require('./helpers/routeSamples');
const { api, makeUser, getSuperAdmin, makeStaff, closeDb } = require('./helpers/client');

const ID = SAMPLE_ID;

// ---------- Every address to check, with the permission it needs ----------

function fromRuleTable(mount, rules) {
  const cases = [];
  for (const [method, pattern] of rules) {
    for (const sample of samplePaths(pattern)) {
      const path = sample || '/';
      if (mount === '/api/admin' && ADMIN_DELEGATED_PATHS.test(path)) continue;
      // The first matching rule is the one the server applies.
      const rule = rules.find(([m, p]) => m === method && p.test(path));
      cases.push({ method, url: mount + (sample || ''), permission: rule[2] });
    }
  }
  return cases;
}

const EMAIL_PORTAL = [
  ['GET', '/stats'],
  ['GET', '/campaigns'],
  ['POST', '/audience/preview'],
  ['POST', '/test'],
  ['POST', `/campaigns/${ID}/cancel`],
].map(([method, path]) => ({ method, url: `/api/email-portal${path}`, permission: getEmailPortalPermission(method, path) }));

// Routes that call requirePermission('...') themselves (see routes/*.js).
const DIRECT = [
  ['GET', '/api/blog/admin/posts', 'blog.view'],
  ['GET', `/api/blog/admin/posts/${ID}`, 'blog.view'],
  ['DELETE', `/api/blog/admin/posts/${ID}`, 'blog.manage'],
  ['GET', '/api/feedback/admin/all', 'feedback.view'],
  ['GET', '/api/feedback/admin/stats', 'feedback.view'],
  ['PATCH', `/api/feedback/admin/${ID}`, 'feedback.manage'],
  ['DELETE', `/api/feedback/admin/${ID}`, 'feedback.manage'],
  ['GET', '/api/notifications/digest-queue', 'notifications.view'],
  ['GET', '/api/notifications/logs', 'notifications.view'],
  ['GET', '/api/quiz/admin/questions', 'quiz.view'],
  ['GET', '/api/quiz/admin/dashboard', 'quiz.view'],
  ['GET', '/api/quiz/admin/tournament/proposals', 'quiz.view'],
  ['DELETE', `/api/quiz/admin/question/${ID}`, 'quiz.manage'],
  ['POST', `/api/quiz/admin/tournament/${ID}/cancel`, 'quiz.manage'],
  ['POST', `/api/quiz/admin/user/${ID}/adjust-balance`, 'quiz.balances'],
  ['GET', '/api/referral/admin/codes', 'referrals.view'],
  ['GET', '/api/referral/admin/commissions', 'referrals.view'],
  ['PUT', `/api/referral/admin/codes/${ID}`, 'referrals.manage'],
  ['GET', '/api/admin/live-series/search?q=test', 'recordings.view'],
  ['GET', `/api/admin/live-series/${ID}/recording-history`, 'recordings.view'],
  ['POST', `/api/admin/live-series/${ID}/send-recording`, 'recordings.send'],
  ['GET', '/api/ugc/admin/requests', 'agency.view'],
  ['GET', '/api/ugc/admin/stats', 'agency.view'],
  ['PATCH', `/api/ugc/admin/requests/${ID}`, 'agency.manage'],
  ['GET', '/api/live-quiz/admin/taxonomy', 'livequiz.view'],
  ['POST', '/api/live-quiz/admin/taxonomy/categories', 'livequiz.pool'],
  ['PUT', `/api/live-quiz/admin/taxonomy/subjects/${ID}`, 'livequiz.pool'],
  ['DELETE', `/api/live-quiz/admin/taxonomy/topics/${ID}`, 'livequiz.pool'],
  ['GET', '/api/live-quiz/admin/questions', 'livequiz.view'],
  ['GET', `/api/live-quiz/admin/questions/${ID}`, 'livequiz.view'],
  ['POST', '/api/live-quiz/admin/questions', 'livequiz.pool'],
  ['PUT', `/api/live-quiz/admin/questions/${ID}`, 'livequiz.pool'],
  ['PATCH', `/api/live-quiz/admin/questions/${ID}`, 'livequiz.pool'],
  ['POST', '/api/live-quiz/admin/questions/import/preview', 'livequiz.pool'],
  ['POST', '/api/live-quiz/admin/questions/import', 'livequiz.pool'],
  ['GET', '/api/live-quiz/admin/classes', 'livequiz.view'],
  ['GET', `/api/live-quiz/admin/classes/${ID}`, 'livequiz.view'],
  ['POST', `/api/live-quiz/admin/classes/${ID}/approve`, 'livequiz.review'],
  ['POST', `/api/live-quiz/admin/classes/${ID}/request-changes`, 'livequiz.review'],
  ['POST', `/api/live-quiz/admin/classes/${ID}/reject`, 'livequiz.review'],
  ['POST', `/api/live-quiz/admin/classes/${ID}/cancel`, 'livequiz.manage'],
  ['POST', `/api/live-quiz/admin/payments/${ID}/retry-refund`, 'livequiz.manage'],
  ['GET', '/api/live-quiz/admin/live', 'livequiz.view'],
  ['POST', `/api/live-quiz/admin/classes/${ID}/end-live`, 'livequiz.manage'],
  ['POST', `/api/live-quiz/admin/classes/${ID}/cancel-live`, 'livequiz.manage'],
  ['POST', `/api/live-quiz/admin/classes/${ID}/retry-payout`, 'livequiz.manage'],
  ['POST', '/api/live-quiz/admin/money-check', 'livequiz.manage'],
  ['GET', '/api/admin/marketplace/stores', 'marketplace.view'],
  ['GET', '/api/admin/marketplace/stores/counts', 'marketplace.view'],
  ['GET', `/api/admin/marketplace/stores/${ID}`, 'marketplace.view'],
  ['POST', `/api/admin/marketplace/stores/${ID}/approve`, 'marketplace.sellers'],
  ['POST', `/api/admin/marketplace/stores/${ID}/reject`, 'marketplace.sellers'],
  ['POST', `/api/admin/marketplace/stores/${ID}/suspend`, 'marketplace.sellers'],
  ['POST', `/api/admin/marketplace/stores/${ID}/reinstate`, 'marketplace.sellers'],
  ['GET', '/api/admin/marketplace/cases', 'marketplace.view'],
  ['GET', '/api/admin/marketplace/cases/counts', 'marketplace.view'],
  ['GET', `/api/admin/marketplace/cases/${ID}`, 'marketplace.view'],
  ['POST', `/api/admin/marketplace/cases/${ID}/decide`, 'marketplace.disputes'],
].map(([method, url, permission]) => ({ method, url, permission }));

const CASES = [
  ...fromRuleTable('/api/admin', ADMIN_ROUTE_PERMISSIONS),
  ...fromRuleTable('/api/admin/coupons', COUPON_ROUTE_PERMISSIONS),
  ...fromRuleTable('/api/admin/communities', COMMUNITY_ROUTE_PERMISSIONS),
  ...EMAIL_PORTAL,
  ...DIRECT,
];

// Never grantable, whatever permissions a staff member holds.
const SUPER_ADMIN_ONLY = [
  ['GET', '/api/admin/rate-limiter/stats'],
  ['POST', `/api/admin/account-deletions/${ID}/complete`],
  ['GET', '/api/staff/roles'],
  ['POST', '/api/staff/roles'],
  ['GET', '/api/staff/members'],
  ['POST', '/api/staff/logins'],
  ['POST', `/api/staff/members/${ID}/password`],
  ['GET', '/api/webhooks/security/stats'],
  ['POST', '/api/webhooks/security/block-ip'],
  ['POST', '/api/webhooks/security/unblock-ip'],
  ['GET', '/event/registrations'],
];

const label = (c) => `${c.method} ${c.url}`;
const group = (code) => code.split('.')[0];

// ---------- People ----------

const staffByPermission = new Map();
let viewer;
let root;
let unrelated; // two staff with one permission each, from different areas

beforeAll(async () => {
  root = await getSuperAdmin();
  viewer = await makeUser();
  unrelated = [await makeStaff(['audit.view']), await makeStaff(['socials.view'])];
  for (const permission of new Set(CASES.map((c) => c.permission))) {
    staffByPermission.set(permission, await makeStaff([permission]));
  }
});

afterAll(closeDb);

// ---------- Checks ----------

test('every permission the routes use exists', () => {
  const unknown = [...new Set(CASES.map((c) => c.permission))].filter((p) => !ALL_PERMISSIONS.includes(p));
  expect(unknown).toEqual([]);
});

// Who-can-do-what, pinned. A change to any rule fails here until it is accepted
// on purpose (`npm run test:integration -- -u`), so it shows up in review.
test('the permission map has not changed unnoticed', () => {
  expect(CASES.map((c) => `${label(c)} -> ${c.permission}`)).toMatchSnapshot();
});

test('the super-admin-only examples are not covered by any rule', () => {
  const covered = SUPER_ADMIN_ONLY.filter(
    ([method, url]) =>
      url.startsWith('/api/admin/') &&
      ADMIN_ROUTE_PERMISSIONS.some(([m, p]) => m === method && p.test(url.slice('/api/admin'.length)))
  );
  expect(covered).toEqual([]);
});

test(`staff with the right permission get in (${CASES.length} addresses)`, async () => {
  const wrong = [];
  for (const c of CASES) {
    const res = await api(c.method, c.url, { token: staffByPermission.get(c.permission).token, body: c.method === 'GET' ? undefined : {} });
    if (res.status === 401 || res.status === 403) wrong.push(`${label(c)} [${c.permission}] -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});

test('staff without the permission are refused', async () => {
  const wrong = [];
  for (const c of CASES) {
    const other = unrelated.find((s, i) => group(['audit.view', 'socials.view'][i]) !== group(c.permission));
    const res = await api(c.method, c.url, { token: other.token, body: c.method === 'GET' ? undefined : {} });
    if (res.status !== 403) wrong.push(`${label(c)} [${c.permission}] -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});

test('ordinary users are refused', async () => {
  const wrong = [];
  for (const c of CASES) {
    const res = await api(c.method, c.url, { token: viewer.token, body: c.method === 'GET' ? undefined : {} });
    if (res.status !== 403) wrong.push(`${label(c)} -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});

test('nobody signed in is refused', async () => {
  const wrong = [];
  for (const c of CASES) {
    const res = await api(c.method, c.url, { body: c.method === 'GET' ? undefined : {} });
    if (res.status !== 401) wrong.push(`${label(c)} -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});

test('super admins get in everywhere', async () => {
  const wrong = [];
  for (const c of CASES) {
    const res = await api(c.method, c.url, { token: root.token, body: c.method === 'GET' ? undefined : {} });
    if (res.status === 401 || res.status === 403) wrong.push(`${label(c)} -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});

test('staff holding every permission still cannot reach super-admin-only routes', async () => {
  const everything = await makeStaff(ALL_PERMISSIONS, { firstname: 'AllPerms' });
  const wrong = [];
  for (const [method, url] of SUPER_ADMIN_ONLY) {
    const res = await api(method, url, { token: everything.token, body: method === 'GET' ? undefined : {} });
    if (res.status !== 403) wrong.push(`${method} ${url} -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});

test('nobody signed in can read the old summit registrations', async () => {
  expect((await api('GET', '/event/registrations')).status).toBe(401);
});

test('ordinary users cannot touch webhook security or read registrations', async () => {
  const wrong = [];
  for (const [method, url] of SUPER_ADMIN_ONLY.filter(([, u]) => /^\/(api\/webhooks|event)\//.test(u))) {
    const res = await api(method, url, { token: viewer.token, body: method === 'GET' ? undefined : { ip: '203.0.113.9' } });
    if (res.status !== 403) wrong.push(`${method} ${url} -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});
