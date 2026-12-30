import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'x'.repeat(8) + 'unit-test-secret-for-blog-visibility-0123456789';

import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import AdminStaff from '../src/models/AdminStaff';
import { requireAdminAccess, postScopeFilter, postVisible } from '../src/middleware/adminAccess';

const ME = '64b0000000000000000000a1';
const A1 = '64b000000000000000000b01';
const A2 = '64b000000000000000000b02';
const OTHER = '64b000000000000000000b99';

function stub(over: any) {
  (AdminStaff as any).findById = () => ({ select: () => ({ lean: async () => ({
    _id: ME, name: 'Asha', email: 'a@x.com', type: 'author', isActive: true, tokenVersion: 0,
    permissions: { blog: { read: true } }, ownPostsOnly: true, visibleAuthors: [], ...over,
  }) }) });
}
async function load(over: any) {
  stub(over);
  const req: any = { headers: { authorization: `Bearer ${jwt.sign({ id: ME, accountType: 'staff', tv: 0 }, process.env.JWT_SECRET!)}` } };
  await new Promise<void>((resolve) => {
    const res: any = { status: () => res, json: () => { resolve(); return res; } };
    requireAdminAccess(req, res, () => resolve());
  });
  return req;
}

test('"show all blogs": no restriction at all', async () => {
  const req = await load({ ownPostsOnly: false, visibleAuthors: [A1] });
  assert.equal(postScopeFilter(req), null);
  assert.equal(postVisible(req, { createdBy: OTHER, author: OTHER }), true);
});

test('default (none selected): only their own posts', async () => {
  const req = await load({});
  const f: any = postScopeFilter(req);
  assert.deepEqual(Object.keys(f), ['createdBy']);
  assert.equal(String(f.createdBy), ME);
  assert.ok(f.createdBy instanceof mongoose.Types.ObjectId);
  assert.equal(postVisible(req, { createdBy: ME, author: OTHER }), true);
  assert.equal(postVisible(req, { createdBy: OTHER, author: A1 }), false);
});

test('custom authors: own posts PLUS posts bylined to the chosen authors, nothing else', async () => {
  const req = await load({ visibleAuthors: [A1, A2] });
  const f: any = postScopeFilter(req);
  assert.equal(f.$or.length, 2);
  assert.equal(String(f.$or[0].createdBy), ME);
  assert.deepEqual(f.$or[1].author.$in.map(String), [A1, A2]);

  assert.equal(postVisible(req, { createdBy: OTHER, author: A1 }), true);                // chosen author, plain id
  assert.equal(postVisible(req, { createdBy: OTHER, author: { _id: A2, name: 'x' } }), true); // populated author
  assert.equal(postVisible(req, { createdBy: OTHER, author: OTHER }), false);            // someone else's
  assert.equal(postVisible(req, { createdBy: ME, author: OTHER }), true);                // always their own
});

test('the super admin is never restricted', async () => {
  const req: any = { headers: { authorization: `Bearer ${jwt.sign({ id: 'sa1', accountType: 'superadmin' }, process.env.JWT_SECRET!)}` } };
  await new Promise<void>((resolve) => requireAdminAccess(req, { status: () => ({ json: () => resolve() }) } as any, () => resolve()));
  assert.equal(postScopeFilter(req), null);
  assert.equal(postVisible(req, { createdBy: OTHER }), true);
});
