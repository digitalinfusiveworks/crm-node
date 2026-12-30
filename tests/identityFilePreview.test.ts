import test from 'node:test';
import assert from 'node:assert/strict';
import FileAsset from '../src/models/FileAsset';
import IdentityDocument from '../src/models/IdentityDocument';
import TeamMember from '../src/models/TeamMember';
import * as visibility from '../src/utils/recordVisibility';
import * as s3 from '../src/services/s3Service';
import { canAccessIdentityFile, isPreviewableMime } from '../src/services/identityFileAccess';
import { getDownloadUrl } from '../src/controllers/files';

// Admins used to be handed a link that FORCED a download for every document. Now images and
// PDFs can be shown in the browser, and identity documents (PAN / Aadhaar ...) are limited to
// the employee, the owner and their reviewers. Models and S3 are stubbed; no database needed.

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const OWNER_ID = WS;
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const EMP = '66f1cccccccccccccccccccc'; // the employee whose document it is
const FILE = '66f1dddddddddddddddddddd';

function chain(result: any) {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate']) p[m] = () => p;
  return p;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const memberReq = (over: any = {}): any => ({ accountType: 'member', userId: ME, workspaceId: WS, query: {}, params: { id: FILE }, ...over });
const ownerReq = (over: any = {}): any => ({ accountType: 'owner', userId: OWNER_ID, workspaceId: WS, query: {}, params: { id: FILE }, ...over });
const file = (over: any = {}) => ({ _id: FILE, workspaceId: WS, uploadedBy: EMP, module: 'identityDocument', key: 'ws/id/pan.png', originalName: 'pan.png', mimeType: 'image/png', ...over });

function asMember(t: any, { accessLevel, perms = [] as string[] }: { accessLevel?: string; perms?: string[] }) {
  t.mock.method(TeamMember, 'findById', () => chain({
    role: { accessLevel },
    permissions: perms.map((m) => ({ module: m, permission: { read: true } })),
  }));
}
const docOf = (t: any, employeeId: string | null) =>
  t.mock.method(IdentityDocument, 'findOne', () => chain(employeeId ? { employeeId } : null));

// ── previewable types ────────────────────────────────────────────────────────

test('only images and PDFs are previewable — never HTML/SVG/zip/docx', () => {
  for (const ok of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'IMAGE/PNG']) assert.equal(isPreviewableMime(ok), true, ok);
  for (const no of ['text/html', 'image/svg+xml', 'application/zip', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '', undefined, null]) assert.equal(isPreviewableMime(no as any), false, String(no));
});

// ── who may open an identity file ────────────────────────────────────────────

test('workspace owner may open any identity file', async () => {
  assert.equal(await canAccessIdentityFile(ownerReq(), file()), true);
});

test('the employee may open their own document', async (t) => {
  docOf(t, ME);
  assert.equal(await canAccessIdentityFile(memberReq(), file()), true);
});

test('whoever uploaded the file may open it before it is saved to a document', async (t) => {
  docOf(t, null);
  assert.equal(await canAccessIdentityFile(memberReq(), file({ uploadedBy: ME })), true);
});

test("an ordinary employee can NOT open someone else's document", async (t) => {
  docOf(t, EMP);
  asMember(t, { accessLevel: 'Executive', perms: [] });
  assert.equal(await canAccessIdentityFile(memberReq(), file()), false);
});

test('a file that is not attached to any document is closed to everyone but the owner/uploader', async (t) => {
  docOf(t, null);
  asMember(t, { accessLevel: 'Admin' });
  assert.equal(await canAccessIdentityFile(memberReq(), file()), false);
});

test('Admin-level members may open anyone\'s document', async (t) => {
  docOf(t, EMP);
  asMember(t, { accessLevel: 'Admin' });
  assert.equal(await canAccessIdentityFile(memberReq(), file()), true);
});

test('a reviewer with onboarding access sees only their reporting subtree (same as the review queue)', async (t) => {
  docOf(t, EMP);
  asMember(t, { accessLevel: 'Manager', perms: ['onboarding'] });
  const sub = t.mock.method(visibility, 'getReportingSubtreeIds', async () => [ME, EMP]);
  assert.equal(await canAccessIdentityFile(memberReq(), file()), true);
  sub.mock.restore();
  t.mock.method(visibility, 'getReportingSubtreeIds', async () => [ME]);
  assert.equal(await canAccessIdentityFile(memberReq(), file()), false);
});

test('directory access: Manager limited to subtree, Executive never, other roles with employees:read allowed', async (t) => {
  docOf(t, EMP);
  const sub = t.mock.method(visibility, 'getReportingSubtreeIds', async () => [ME]); // EMP is NOT in my subtree

  asMember(t, { accessLevel: 'Manager', perms: ['employees'] });
  assert.equal(await canAccessIdentityFile(memberReq(), file()), false);

  (TeamMember.findById as any).mock.restore();
  asMember(t, { accessLevel: 'Executive', perms: ['employees'] });
  assert.equal(await canAccessIdentityFile(memberReq(), file()), false);

  (TeamMember.findById as any).mock.restore();
  asMember(t, { accessLevel: undefined, perms: ['employees'] });
  assert.equal(await canAccessIdentityFile(memberReq(), file()), true);

  sub.mock.restore();
  (TeamMember.findById as any).mock.restore();
  t.mock.method(visibility, 'getReportingSubtreeIds', async () => [ME, EMP]);
  asMember(t, { accessLevel: 'Manager', perms: ['employees'] });
  assert.equal(await canAccessIdentityFile(memberReq(), file()), true);
});

// ── the endpoint ─────────────────────────────────────────────────────────────

test('default link is unchanged: it DOWNLOADS (attachment) with the original file name', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file({ module: 'taskAttachment' }));
  const presign = t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/dl');
  const res = mockRes();
  await getDownloadUrl(ownerReq(), res);
  assert.deepEqual(presign.mock.calls[0].arguments[0], { key: 'ws/id/pan.png', downloadFileName: 'pan.png' });
  assert.equal(res.body.url, 'https://s3.test/dl');
  assert.equal(res.body.inline, false);
  assert.equal(res.body.previewable, true);
});

test('?preview=1 on an image returns an INLINE link carrying the real content type', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file());
  const presign = t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/view');
  const res = mockRes();
  await getDownloadUrl(ownerReq({ query: { preview: '1' } }), res);
  assert.deepEqual(presign.mock.calls[0].arguments[0], { key: 'ws/id/pan.png', previewMimeType: 'image/png' });
  assert.equal(res.body.inline, true);
  assert.equal(res.body.mimeType, 'image/png');
  assert.equal(res.body.fileName, 'pan.png');
});

test('?preview=1 works for PDFs too', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file({ mimeType: 'application/pdf', originalName: 'aadhaar.pdf' }));
  const presign = t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/view');
  const res = mockRes();
  await getDownloadUrl(ownerReq({ query: { preview: 'true' } }), res);
  assert.equal((presign.mock.calls[0].arguments[0] as any).previewMimeType, 'application/pdf');
  assert.equal(res.body.inline, true);
});

test('?preview=1 on a type that cannot be shown falls back to a download link and says so', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file({ module: 'taskAttachment', mimeType: 'application/zip', originalName: 'a.zip' }));
  const presign = t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/dl');
  const res = mockRes();
  await getDownloadUrl(ownerReq({ query: { preview: '1' } }), res);
  assert.deepEqual(presign.mock.calls[0].arguments[0], { key: 'ws/id/pan.png', downloadFileName: 'a.zip' });
  assert.equal(res.body.previewable, false);
  assert.equal(res.body.inline, false);
});

test("another employee's identity document is refused (403) and no link is created", async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file());
  docOf(t, EMP);
  asMember(t, { accessLevel: 'Executive' });
  const presign = t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/x');
  const res = mockRes();
  await getDownloadUrl(memberReq({ query: { preview: '1' } }), res);
  assert.equal(res.statusCode, 403);
  assert.equal(presign.mock.callCount(), 0);
});

test('the same refusal applies to plain downloads, not just previews', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file());
  docOf(t, EMP);
  asMember(t, { accessLevel: 'Executive' });
  const presign = t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/x');
  const res = mockRes();
  await getDownloadUrl(memberReq(), res);
  assert.equal(res.statusCode, 403);
  assert.equal(presign.mock.callCount(), 0);
});

test('an employee can preview their own document', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file());
  docOf(t, ME);
  t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/view');
  const res = mockRes();
  await getDownloadUrl(memberReq({ query: { preview: '1' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.inline, true);
});

test('files of other modules are not affected by the identity check', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file({ module: 'taskAttachment' }));
  const find = t.mock.method(IdentityDocument, 'findOne', () => chain(null));
  t.mock.method(s3, 'getPresignedDownloadUrl', async () => 'https://s3.test/x');
  const res = mockRes();
  await getDownloadUrl(memberReq({ query: { preview: '1' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(find.mock.callCount(), 0);
});

test('protected modules keep their own rules (brand assets are still refused here)', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => file({ module: 'brandAsset' }));
  const res = mockRes();
  await getDownloadUrl(ownerReq(), res);
  assert.equal(res.statusCode, 403);
});

test('an unknown file is a 404', async (t) => {
  t.mock.method(FileAsset, 'findOne', async () => null);
  const res = mockRes();
  await getDownloadUrl(ownerReq(), res);
  assert.equal(res.statusCode, 404);
});
