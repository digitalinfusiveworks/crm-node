import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'x'.repeat(8) + 'unit-test-secret-for-admin-staff-0123456789';

import jwt from 'jsonwebtoken';
import {
  ADMIN_MODULES, normalizePermissions, applyImplications, hasAdminPermission,
} from '../src/config/adminPermissions';
import AdminStaff from '../src/models/AdminStaff';
import {
  requireAdminAccess, requireAdminPermission, requireAnyAdminPermission, ownPostsScope, linkedBlogAuthor,
} from '../src/middleware/adminAccess';
import { requireAuth } from '../src/middleware/auth';

// requireAuth now also checks server-side logout (D-07), workspace suspension and the single-session
// rule; each needs a database. Answer them in memory so these tests exercise the access rules only.
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('../src/services/tokenRevocation').isTokenRevoked = async () => false;
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('../src/services/singleSession').mayUseWorkspace = async () => true;
// eslint-disable-next-line @typescript-eslint/no-var-requires
require('../src/services/workspaceAccess').isWorkspaceSuspended = async () => false;


// ── permission rules ─────────────────────────────────────────────────────────
test('update implies write and read; write implies read; delete implies read', () => {
  const all = ['read', 'write', 'update', 'delete'] as const;
  assert.deepEqual(applyImplications({ update: true }, [...all]), { read: true, write: true, update: true });
  assert.deepEqual(applyImplications({ write: true }, [...all]), { read: true, write: true });
  assert.deepEqual(applyImplications({ delete: true }, [...all]), { read: true, delete: true });
  assert.deepEqual(applyImplications({ read: true }, [...all]), { read: true });
  assert.deepEqual(applyImplications({}, [...all]), {});
});

test('normalizePermissions drops unknown modules/actions, applies implications and omits empty modules', () => {
  const out = normalizePermissions({
    blog: { update: true, hack: true },
    glossary: { delete: true },
    notifications: { update: true },        // not offered for notifications → nothing left
    nonsense: { read: true },
    demoRequests: { read: false },
    contactInquiries: { read: 'yes' },      // only literal true counts
  });
  assert.deepEqual(out, {
    blog: { read: true, write: true, update: true },
    glossary: { read: true, delete: true },
  });
  assert.deepEqual(normalizePermissions(null), {});
  assert.deepEqual(normalizePermissions([]), {});
  assert.deepEqual(normalizePermissions('blog'), {});
});

test('a module only offers actions that make sense for it', () => {
  const n = ADMIN_MODULES.find((m) => m.key === 'notifications')!;
  assert.deepEqual(n.actions, ['read', 'write']);
  const keys = ADMIN_MODULES.map((m) => m.key);
  assert.equal(new Set(keys).size, keys.length, 'module keys are unique');
  assert.equal(hasAdminPermission({ blog: { read: true } }, 'blog', 'read'), true);
  assert.equal(hasAdminPermission({ blog: { read: true } }, 'blog', 'delete'), false);
  assert.equal(hasAdminPermission(undefined, 'blog', 'read'), false);
});

// ── middleware (AdminStaff lookups stubbed — no database needed) ──────────────
function fakeRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
}
function fakeReq(token?: string) {
  return { headers: token ? { authorization: `Bearer ${token}` } : {} } as any;
}
function sign(payload: Record<string, unknown>) {
  return jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: '1h' });
}
function stubStaff(doc: any) {
  (AdminStaff as any).findById = () => ({ select: () => ({ lean: async () => doc }) });
}
/** Runs a guard and tells you whether it called next(). */
function run(guard: any, req: any): Promise<{ res: any; passed: boolean }> {
  const res = fakeRes();
  return new Promise((resolve) => {
    let passed = false;
    const done = () => resolve({ res, passed });
    const origJson = res.json;
    res.json = (b: unknown) => { origJson(b); done(); return res; };
    guard(req, res, () => { passed = true; done(); });
  });
}

const staffDoc = (over: any = {}) => ({
  _id: 'staff1', name: 'Asha', email: 'asha@x.com', type: 'author', isActive: true, tokenVersion: 0,
  ownPostsOnly: true, blogAuthor: undefined,
  permissions: { blog: { read: true, write: true } },
  ...over,
});
const staffToken = (tv = 0) => sign({ id: 'staff1', accountType: 'staff', tv });

test('super admin passes every admin guard', async () => {
  const req = fakeReq(sign({ id: 'sa1', accountType: 'superadmin' }));
  const { passed } = await run(requireAdminPermission('blog', 'delete'), req);
  assert.equal(passed, true);
  assert.equal(ownPostsScope(req), null);
});

test('staff passes only for actions they hold', async () => {
  stubStaff(staffDoc());
  assert.equal((await run(requireAdminPermission('blog', 'read'), fakeReq(staffToken()))).passed, true);
  assert.equal((await run(requireAdminPermission('blog', 'write'), fakeReq(staffToken()))).passed, true);

  const noUpdate = await run(requireAdminPermission('blog', 'update'), fakeReq(staffToken()));
  assert.equal(noUpdate.passed, false);
  assert.equal(noUpdate.res.statusCode, 403);
  assert.equal(noUpdate.res.body.code, 'ADMIN_PERMISSION_DENIED');

  const otherModule = await run(requireAdminPermission('glossary', 'read'), fakeReq(staffToken()));
  assert.equal(otherModule.res.statusCode, 403);
});

test('requireAnyAdminPermission accepts any one of the listed pairs', async () => {
  stubStaff(staffDoc());
  const guard = requireAnyAdminPermission([['blogCategories', 'read'], ['blog', 'read']]);
  assert.equal((await run(guard, fakeReq(staffToken()))).passed, true);
  const none = requireAnyAdminPermission([['blogCategories', 'read'], ['glossary', 'read']]);
  assert.equal((await run(none, fakeReq(staffToken()))).res.statusCode, 403);
});

test('deactivated, deleted, or signed-out staff are refused immediately', async () => {
  stubStaff(staffDoc({ isActive: false }));
  const off = await run(requireAdminPermission('blog', 'read'), fakeReq(staffToken()));
  assert.equal(off.res.statusCode, 403);
  assert.equal(off.res.body.code, 'ADMIN_ACCOUNT_DEACTIVATED');

  stubStaff(null);
  assert.equal((await run(requireAdminAccess, fakeReq(staffToken()))).res.statusCode, 401);

  // password reset bumps tokenVersion → the old token dies
  stubStaff(staffDoc({ tokenVersion: 3 }));
  assert.equal((await run(requireAdminAccess, fakeReq(staffToken(2)))).res.statusCode, 401);
  assert.equal((await run(requireAdminAccess, fakeReq(staffToken(3)))).passed, true);
});

test('no token, bad token, and non-admin tokens are refused', async () => {
  assert.equal((await run(requireAdminAccess, fakeReq())).res.statusCode, 401);
  assert.equal((await run(requireAdminAccess, fakeReq('garbage'))).res.statusCode, 401);
  const owner = sign({ id: 'u1' }); // workspace owner token (no accountType)
  assert.equal((await run(requireAdminAccess, fakeReq(owner))).res.statusCode, 403);
  const member = sign({ id: 'm1', accountType: 'member', invitedBy: 'u1' });
  assert.equal((await run(requireAdminAccess, fakeReq(member))).res.statusCode, 403);
});

test('a staff token is rejected by the regular requireAuth (cannot reach workspace routes)', async () => {
  stubStaff(staffDoc());
  const { res, passed } = await run(requireAuth, fakeReq(staffToken()));
  assert.equal(passed, false);
  assert.equal(res.statusCode, 403);
});

test('author scope helpers: own-posts restriction and linked byline', async () => {
  stubStaff(staffDoc({ blogAuthor: 'author9' }));
  const req = fakeReq(staffToken());
  await run(requireAdminAccess, req);
  assert.equal(ownPostsScope(req), 'staff1');
  assert.equal(linkedBlogAuthor(req), 'author9');

  stubStaff(staffDoc({ ownPostsOnly: false, blogAuthor: undefined }));
  const req2 = fakeReq(staffToken());
  await run(requireAdminAccess, req2);
  assert.equal(ownPostsScope(req2), null);
  assert.equal(linkedBlogAuthor(req2), null);
});
