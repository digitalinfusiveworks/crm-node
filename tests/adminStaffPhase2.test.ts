import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'x'.repeat(8) + 'unit-test-secret-for-admin-staff-phase2-0123456789';
delete process.env.ADMIN_PANEL_URL;

import jwt from 'jsonwebtoken';
import { ADMIN_MODULES, normalizePermissions, applyImplications } from '../src/config/adminPermissions';
import AdminStaff from '../src/models/AdminStaff';
import { requireAdminPermission, requireAnyRoleOrStaff, canPublish } from '../src/middleware/adminAccess';
import { affiliatePermissionFor } from '../src/services/affiliateAdminBridge';
import { safeLoginUrl, buildStaffAccessEmail } from '../src/services/adminStaffEmail';
import { withAdminPerson } from '../src/services/adminPeople';
import SuperAdmin from '../src/models/SuperAdmin';
import User from '../src/models/User';

// requireAuth now also checks server-side logout (D-07), workspace suspension and the single-session
// rule; each needs a database. Answer them in memory so these tests exercise the access rules only.
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('../src/services/tokenRevocation').isTokenRevoked = async () => false;
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('../src/services/singleSession').mayUseWorkspace = async () => true;
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('../src/services/workspaceAccess').isWorkspaceSuspended = async () => false;


const ALL = ['read', 'write', 'update', 'delete', 'publish'] as const;

// ── Publish permission ───────────────────────────────────────────────────────
test('publish implies read only — it does not include editing', () => {
  assert.deepEqual(applyImplications({ publish: true }, [...ALL]), { read: true, publish: true });
  assert.deepEqual(applyImplications({ update: true }, [...ALL]), { read: true, write: true, update: true }); // update does NOT publish
});

test('only blog, glossary, knowledge base and SEO visibility offer Publish; modules without it ignore it', () => {
  const withPublish = ADMIN_MODULES.filter((m) => m.actions.includes('publish')).map((m) => m.key).sort();
  assert.deepEqual(withPublish, ['blog', 'glossary', 'knowledgeBase', 'seoVisibility']);
  assert.deepEqual(normalizePermissions({ coupons: { publish: true }, blog: { publish: true } }), { blog: { read: true, publish: true } });
});

test('catalogue covers the newly opened modules with sensible actions', () => {
  const by = Object.fromEntries(ADMIN_MODULES.map((m) => [m.key, m.actions]));
  for (const k of ['supportTickets', 'hireServices', 'pricing', 'salesRequests', 'coupons', 'affiliate', 'affiliatePayouts', 'accountManagers']) {
    assert.ok(by[k], `${k} is in the catalogue`);
  }
  assert.deepEqual(by.pricing, ['read', 'update']);        // prices are only ever changed, never created/deleted here
  assert.deepEqual(by.affiliatePayouts, ['read', 'update']);
  assert.equal(new Set(ADMIN_MODULES.map((m) => m.key)).size, ADMIN_MODULES.length);
});

// ── helpers shared with the earlier file ─────────────────────────────────────
function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}
const tokenFor = (p: any) => jwt.sign(p, process.env.JWT_SECRET!, { expiresIn: '1h' });
const staffToken = tokenFor({ id: 'staff1', accountType: 'staff', tv: 0 });
const stub = (permissions: any) => {
  (AdminStaff as any).findById = () => ({ select: () => ({ lean: async () => ({
    _id: 'staff1', name: 'Asha', email: 'a@x.com', type: 'staff', isActive: true, tokenVersion: 0, ownPostsOnly: false, permissions,
  }) }) });
};
function run(guard: any, req: any): Promise<{ res: any; passed: boolean }> {
  const res = fakeRes();
  return new Promise((resolve) => {
    let passed = false;
    const origJson = res.json;
    res.json = (b: unknown) => { origJson(b); resolve({ res, passed }); return res; };
    guard(req, res, () => { passed = true; resolve({ res, passed }); });
  });
}
const reqWith = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as any;

test('canPublish: super admin always, staff only with Publish on that module', async () => {
  stub({ blog: { read: true, write: true, update: true }, glossary: { read: true, publish: true } });
  const req = reqWith(staffToken);
  await run(requireAdminPermission('blog', 'read'), req);
  assert.equal(canPublish(req, 'blog'), false);      // can edit, cannot publish
  assert.equal(canPublish(req, 'glossary'), true);
  const sa = reqWith(tokenFor({ id: 'sa1', accountType: 'superadmin' }));
  await run(requireAdminPermission('blog', 'read'), sa);
  assert.equal(canPublish(sa, 'blog'), true);
  assert.equal(canPublish({ headers: {} } as any, 'blog'), true); // no staff context = super admin
});

// ── tickets / hire services: staff vs workspace users ────────────────────────
test('requireAnyRoleOrStaff: staff need the admin permission and are then treated as support-side', async () => {
  stub({ supportTickets: { read: true, write: true } });
  const guard = requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'read');
  const req = reqWith(staffToken);
  const ok = await run(guard, req);
  assert.equal(ok.passed, true);
  assert.equal(req.accountType, 'superadmin');       // controllers then show every workspace's tickets
  assert.ok(req.adminStaff, 'staff context kept so replies are attributed to the staff member');

  const denied = await run(requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'delete'), reqWith(staffToken));
  assert.equal(denied.res.statusCode, 403);
});

test('requireAnyRoleOrStaff: a forged "staff" claim is not trusted; real owner tokens still use the workspace path', async () => {
  const forged = jwt.sign({ id: 'x', accountType: 'staff' }, 'wrong-secret');
  const r = await run(requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'read'), reqWith(forged));
  assert.equal(r.res.statusCode, 401);

  // requireAuth now checks the owner's passwordChangedAt (D-06): answer without a database.
  (User as any).findById = () => ({ select: () => ({ lean: async () => ({ passwordChangedAt: null }) }) });
  const owner = tokenFor({ id: 'u1' }); // workspace owner → requireAnyRole → requirePermission (owners always pass)
  const o = await run(requireAnyRoleOrStaff('support', 'read', 'supportTickets', 'read'), reqWith(owner));
  assert.equal(o.passed, true);
  assert.equal((reqWith(owner) as any).adminStaff, undefined);
});

// ── affiliate proxy permission map ───────────────────────────────────────────
test('affiliate endpoints map to the right module; sensitive ones stay super-admin only', () => {
  const id = 'a'.repeat(24);
  assert.deepEqual(affiliatePermissionFor('GET', '/overview'), { module: 'affiliate', action: 'read' });
  assert.deepEqual(affiliatePermissionFor('PATCH', `/commissions/${id}`), { module: 'affiliate', action: 'update' });
  assert.deepEqual(affiliatePermissionFor('GET', '/payouts'), { module: 'affiliatePayouts', action: 'read' });
  assert.deepEqual(affiliatePermissionFor('GET', `/partners/${id}/payout-details`), { module: 'affiliatePayouts', action: 'read' });
  assert.deepEqual(affiliatePermissionFor('POST', '/payouts/run'), { module: 'affiliatePayouts', action: 'update' });
  assert.deepEqual(affiliatePermissionFor('PATCH', `/payouts/${id}`), { module: 'affiliatePayouts', action: 'update' });
  assert.equal(affiliatePermissionFor('GET', '/fraud'), null);
  assert.equal(affiliatePermissionFor('GET', '/audit-log'), null);
  assert.equal(affiliatePermissionFor('POST', `/fraud/${id}/action`), null);
  assert.equal(affiliatePermissionFor('DELETE', '/partners'), null);
});

// ── emailed login details ────────────────────────────────────────────────────
test('safeLoginUrl: only http(s), always the /login page, env overrides the browser-supplied URL', () => {
  assert.equal(safeLoginUrl('https://admin.cubigent.com/workspaces?x=1#y'), 'https://admin.cubigent.com/login');
  assert.equal(safeLoginUrl('javascript:alert(1)'), null);
  assert.equal(safeLoginUrl('not a url'), null);
  assert.equal(safeLoginUrl(undefined), null);
  process.env.ADMIN_PANEL_URL = 'https://panel.example.com/anything';
  assert.equal(safeLoginUrl('https://evil.example.org'), 'https://panel.example.com/login');
  delete process.env.ADMIN_PANEL_URL;
});

test('the access email contains the details, escapes HTML, and differs for resets', () => {
  const created = buildStaffAccessEmail({ to: 'a@x.com', name: '<b>Asha</b>', loginUrl: 'https://admin.example.com/login', password: 'p&ss<1>', reset: false, invitedBy: 'Super Admin' });
  assert.match(created.subject, /login details/i);
  assert.ok(created.html.includes('https://admin.example.com/login'));
  assert.ok(created.html.includes('a@x.com'));
  assert.ok(!created.html.includes('<b>Asha</b>'), 'name is escaped');
  assert.ok(!created.html.includes('p&ss<1>'), 'password is escaped');
  assert.ok(created.html.includes('p&amp;ss&lt;1&gt;'));
  const reset = buildStaffAccessEmail({ to: 'a@x.com', name: 'Asha', loginUrl: 'https://admin.example.com/login', password: 'x1y2z3w4', reset: true });
  assert.match(reset.subject, /reset/i);
});

// ── names for records made by staff ──────────────────────────────────────────
test('withAdminPerson resolves names from both the super admin and staff collections', async () => {
  (SuperAdmin as any).find = () => ({ select: () => ({ lean: async () => [{ _id: 'sa1', name: 'Boss', email: 'boss@x.com' }] }) });
  (AdminStaff as any).find = () => ({ select: () => ({ lean: async () => [{ _id: 'st1', name: 'Asha', email: 'a@x.com' }] }) });
  const rows = await withAdminPerson([{ changedBy: 'sa1' }, { changedBy: 'st1' }, { changedBy: 'gone' }], 'changedBy');
  assert.equal((rows[0].changedBy as any).name, 'Boss');
  assert.equal((rows[1].changedBy as any).name, 'Asha');
  assert.equal(rows[2].changedBy, null);
});
