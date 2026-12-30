/**
 * Contracts & proposals (client documents) — create, edit, upload → confirm →
 * attach, record sent / signed, revisions, duplicate / renew, archive, reminders,
 * comments, idempotency and optimistic locking.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(119)]);
let seq = 0;
const idem = () => `cd-${Date.now()}-${++seq}`;
const day = 864e5;
const ymd = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString().slice(0, 10);

function http(token: string) {
  const a = as(token);
  const go = (m: 'post' | 'put' | 'delete', url: string, body: any = {}, key = idem()) => (a as any)[m](url).set('Idempotency-Key', key).send(body);
  return { a, post: (u: string, b?: any, k?: string) => go('post', u, b, k), put: (u: string, b?: any, k?: string) => go('put', u, b, k), del: (u: string, b?: any) => go('delete', u, b) };
}

async function setup() {
  const owner = await createOwner();
  const c = await as(owner.token).post('/api/clients').send({ companyName: 'Stark Industries', contactName: 'Pepper', contactEmail: 'pepper@stark.test' });
  expectStatus(c, 201);
  const clientId = String(c.body.client?._id ?? c.body._id);
  return { owner, clientId, h: http(owner.token) };
}

async function create(h: ReturnType<typeof http>, clientId: string, o: Record<string, any> = {}) {
  const res = await h.post('/api/client-documents', { clientId, title: 'Master services agreement', category: 'Contract', startDate: ymd(0), endDate: ymd(365), timezone: 'Asia/Kolkata', ...o });
  expectStatus(res, 201);
  return res.body.document;
}
const revs = (d: any) => ({ expectedDocumentRevision: d.revision, expectedVersionRevision: d.currentVersion.revision });
const reload = async (h: ReturnType<typeof http>, id: string) => (await h.a.get(`/api/client-documents/${id}`)).body.document;

async function uploadPdf(h: ReturnType<typeof http>, d: any, role = 'original', name = 'msa.pdf') {
  const up = await h.post(`/api/client-documents/${d._id}/upload-url`, { role, fileName: name, mimeType: 'application/pdf', sizeBytes: PDF.length, ...revs(d) });
  expectStatus(up, 200);
  expect(up.body.uploadUrl).toMatch(/^https:/);
  putFakeObject(up.body.key, PDF.length, 'application/pdf', PDF);
  const conf = await h.a.post(`/api/client-documents/${d._id}/files/${up.body.fileId}/confirm`).send({});
  expectStatus(conf, 200);
  expect(conf.body.file?.status ?? conf.body.document).toBeTruthy();
  return up.body.fileId as string;
}

describe('Client documents — lifecycle', () => {
  it('TC-CDOC-010 @smoke owner creates a contract; it is numbered, Draft, and listed', async () => {
    const { h, clientId } = await setup();
    const d = await create(h, clientId);
    expect(d.documentNumber).toMatch(/^CP-\d{4}-000001$/);
    expect(d.currentVersion).toMatchObject({ versionNumber: 1, executionStatus: 'Draft' });
    expect(d.availableActions).toEqual(expect.arrayContaining(['archive', 'duplicate']));
    const list = await h.a.get('/api/client-documents').query({ q: 'master', category: 'Contract', clientId });
    expect(list.body.pagination.total).toBe(1);
    const s = await h.a.get('/api/client-documents/summary');
    expect(s.body.summary.All).toBe(1);
    const opts = await h.a.get('/api/client-documents/options');
    expectStatus(opts, 200);
  });

  it.each([
    ['unknown client', { clientId: '65f0a0a0a0a0a0a0a0a0a0a0' }],
    ['bad category', { category: 'Poem' }],
    ['quotation source on a contract', { sourceMode: 'quotation' }],
    ['missing title', { title: '' }],
    ['end before start', { startDate: ymd(10), endDate: ymd(1) }],
  ])('TC-CDOC-011 @regression create rejects %s', async (_l, patch) => {
    const { h, clientId } = await setup();
    const res = await h.post('/api/client-documents', { clientId, title: 'X', category: 'Contract', ...patch });
    expect(res.status).toBe(400);
  });

  it('TC-CDOC-012 @regression idempotent create replays; a reused key with new input is 409', async () => {
    const { h, clientId } = await setup();
    const body = { clientId, title: 'NDA', category: 'NDA' };
    const a = await h.post('/api/client-documents', body, 'k1');
    const b = await h.post('/api/client-documents', body, 'k1');
    expect(String(b.body.document._id)).toBe(String(a.body.document._id));
    expect((await h.post('/api/client-documents', { ...body, title: 'Other' }, 'k1')).body.code).toBe('IDEMPOTENCY_CONFLICT');
    const nonObject = await as((await setup()).owner.token).post('/api/client-documents').set('Content-Type', 'application/json').send('[1]');
    expect(nonObject.status).toBe(400);
  });

  it('TC-CDOC-013 @smoke edit a draft; stale revisions are 409; changing the client is refused', async () => {
    const { h, clientId } = await setup();
    const d = await create(h, clientId);
    const upd = await h.put(`/api/client-documents/${d._id}`, { title: 'MSA v2', description: 'Updated', endDate: ymd(400), ...revs(d) });
    expectStatus(upd, 200);
    expect(upd.body.document.title).toBe('MSA v2');
    const stale = await h.put(`/api/client-documents/${d._id}`, { title: 'again', ...revs(d) });
    expect(stale.status).toBe(409);
    expect((await h.put(`/api/client-documents/${d._id}`, { title: 'x' })).status).toBe(400);
    const other = await as((await setup()).owner.token).get('/api/clients');
    expect(other.status).toBe(200);
    const move = await h.put(`/api/client-documents/${d._id}`, { clientId: '65f0a0a0a0a0a0a0a0a0a0a0', ...revs(upd.body.document) });
    expect(move.status).toBe(400);
  });

  it('TC-CDOC-014 @smoke upload & attach the original, record it sent, then record the signature', async () => {
    const { h, clientId } = await setup();
    let d = await create(h, clientId);
    const fileId = await uploadPdf(h, d);
    d = await reload(h, d._id);
    const att = await h.post(`/api/client-documents/${d._id}/files/${fileId}/attach`, { role: 'original', ...revs(d) });
    expectStatus(att, 200);
    d = att.body.document;
    expect(String(d.currentVersion.originalFileId)).toBe(fileId);
    const dl = await h.a.get(`/api/client-documents/${d._id}/files/${fileId}/url`);
    expectStatus(dl, 200);
    const badSent = await h.post(`/api/client-documents/${d._id}/record-sent`, { recipient: 'not-an-email', sentAt: new Date(Date.now() - 1000).toISOString(), ...revs(d) });
    expect(badSent.status).toBe(400);
    const sent = await h.post(`/api/client-documents/${d._id}/record-sent`, { recipient: 'pepper@stark.test', sentAt: new Date(Date.now() - 60000).toISOString(), note: 'Emailed', ...revs(d) });
    expectStatus(sent, 200);
    d = sent.body.document;
    expect(d.currentVersion.executionStatus).toBe('Sent');
    const sig = await uploadPdf(h, d, 'signedEvidence', 'signed.pdf');
    d = await reload(h, d._id);
    const signed = await h.post(`/api/client-documents/${d._id}/record-signature`, { signedFileId: sig, signedByName: 'Pepper Potts', signedByEmail: 'pepper@stark.test', signedAt: new Date(Date.now() - 30000).toISOString(), ...revs(d) });
    expectStatus(signed, 200);
    d = signed.body.document;
    expect(d.currentVersion.executionStatus).toBe('Signed');
    expect(d.latestSignedVersionId).toBeTruthy();
    const again = await h.post(`/api/client-documents/${d._id}/record-signature`, { signedFileId: sig, signedByName: 'X', ...revs(d) });
    expect(again.status).toBe(409);
    const versions = await h.a.get(`/api/client-documents/${d._id}/versions`);
    expectStatus(versions, 200);
    const v1 = await h.a.get(`/api/client-documents/${d._id}/versions/${d.currentVersion._id}`);
    expect(v1.body.version.files.length).toBeGreaterThanOrEqual(1);
    const act = await h.a.get(`/api/client-documents/${d._id}/activity`);
    expectStatus(act, 200);
  });

  it('TC-CDOC-015 @regression record-sent needs an original; a revision copies files and can only be made once per draft', async () => {
    const { h, clientId } = await setup();
    let d = await create(h, clientId);
    const noFile = await h.post(`/api/client-documents/${d._id}/record-sent`, { recipient: 'a@b.test', sentAt: new Date(Date.now() - 1000).toISOString(), ...revs(d) });
    expect(noFile.status).toBe(400);
    const draftRev = await h.post(`/api/client-documents/${d._id}/versions`, { reason: 'Second pass', ...revs(d) });
    expect(draftRev.status).toBe(409);
    const fileId = await uploadPdf(h, d);
    d = await reload(h, d._id);
    d = (await h.post(`/api/client-documents/${d._id}/files/${fileId}/attach`, { role: 'original', ...revs(d) })).body.document;
    d = (await h.post(`/api/client-documents/${d._id}/record-sent`, { recipient: 'a@b.test', sentAt: new Date(Date.now() - 1000).toISOString(), ...revs(d) })).body.document;
    const rev = await h.post(`/api/client-documents/${d._id}/versions`, { reason: 'Client asked for changes', ...revs(d) });
    expectStatus(rev, 200);
    expect(rev.body.document.currentVersion.versionNumber).toBe(2);
    expect(String(rev.body.document.currentVersion.originalFileId)).toBe(fileId);
  });

  it('TC-CDOC-016 @regression supporting files can be attached and unlinked; bad roles are rejected', async () => {
    const { h, clientId } = await setup();
    let d = await create(h, clientId);
    const fileId = await uploadPdf(h, d, 'supporting', 'annex.pdf');
    d = await reload(h, d._id);
    expect((await h.post(`/api/client-documents/${d._id}/files/${fileId}/attach`, { role: 'banner', ...revs(d) })).status).toBe(400);
    d = (await h.post(`/api/client-documents/${d._id}/files/${fileId}/attach`, { role: 'supporting', ...revs(d) })).body.document;
    expect(d.currentVersion.supportingFileIds.map(String)).toContain(fileId);
    const un = await h.del(`/api/client-documents/${d._id}/files/${fileId}/link`, revs(d));
    expectStatus(un, 200);
    expect(un.body.document.currentVersion.supportingFileIds).toHaveLength(0);
  });

  it.each([
    ['an exe', { fileName: 'x.exe', mimeType: 'application/octet-stream', sizeBytes: 10 }, 415],
    ['a mismatched extension', { fileName: 'x.docx', mimeType: 'application/pdf', sizeBytes: 10 }, 415],
    ['an oversize file', { fileName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 21 * 1024 * 1024 }, 413],
    ['an unknown role', { role: 'cover', fileName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 10 }, 400],
  ])('TC-CDOC-017 @regression upload-url rejects %s', async (_l, body, status) => {
    const { h, clientId } = await setup();
    const d = await create(h, clientId);
    const res = await h.post(`/api/client-documents/${d._id}/upload-url`, { role: 'original', ...body, ...revs(d) });
    expect(res.status).toBe(status);
  });

  it('TC-CDOC-018 @regression confirm rejects missing uploads, size/type mismatches and fake PDFs', async () => {
    const { h, clientId } = await setup();
    const d = await create(h, clientId);
    const up = await h.post(`/api/client-documents/${d._id}/upload-url`, { role: 'original', fileName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: PDF.length, ...revs(d) });
    const confirm = () => h.a.post(`/api/client-documents/${d._id}/files/${up.body.fileId}/confirm`).send({});
    expect((await confirm()).status).toBe(400);
    putFakeObject(up.body.key, PDF.length + 1, 'application/pdf', PDF);
    expect((await confirm()).status).toBe(400);
    putFakeObject(up.body.key, PDF.length, 'application/pdf', Buffer.alloc(PDF.length));
    expect((await confirm()).status).toBe(415);
    putFakeObject(up.body.key, PDF.length, 'application/pdf', PDF);
    expectStatus(await confirm(), 200);
    expectStatus(await confirm(), 200);
    expect((await h.a.post(`/api/client-documents/${d._id}/files/65f0a0a0a0a0a0a0a0a0a0a0/confirm`).send({})).status).toBe(404);
  });

  it('TC-CDOC-019 @regression duplicate and renew create new numbered drafts linked to the source', async () => {
    const { h, clientId } = await setup();
    const d = await create(h, clientId);
    const dup = await h.post(`/api/client-documents/${d._id}/duplicate`, revs(d));
    expectStatus(dup, 200);
    expect(dup.body.document.title).toMatch(/\(copy\)$/);
    const d2 = await reload(h, d._id);
    const ren = await h.post(`/api/client-documents/${d._id}/renew`, revs(d2));
    expectStatus(ren, 200);
    expect(String(ren.body.document.renewedFromDocumentId)).toBe(String(d._id));
    expect((await h.a.get('/api/client-documents')).body.pagination.total).toBe(3);
  });

  it('TC-CDOC-020 @regression archive needs a reason, hides the record, and restore brings it back', async () => {
    const { h, clientId } = await setup();
    let d = await create(h, clientId);
    expect((await h.post(`/api/client-documents/${d._id}/archive`, revs(d))).status).toBe(400);
    const arch = await h.post(`/api/client-documents/${d._id}/archive`, { reason: 'Superseded', ...revs(d) });
    expectStatus(arch, 200);
    d = arch.body.document;
    expect(d.archivedAt).toBeTruthy();
    const archivedList = await h.a.get('/api/client-documents').query({ archived: 'true' });
    expect(archivedList.status).toBe(200);
    const rest = await h.post(`/api/client-documents/${d._id}/restore`, revs(d));
    expectStatus(rest, 200);
    expect(rest.body.document.archivedAt).toBeNull();
  });

  it('TC-CDOC-021 @regression reminders need a finalized version with an end date, in-app channel and 1–20 recipients', async () => {
    const { h, clientId, owner } = await setup();
    let d = await create(h, clientId);
    const draft = await h.put(`/api/client-documents/${d._id}/reminder-settings`, { enabled: true, versionId: d.currentVersion._id, channels: ['inApp'], recipientIds: [owner.id], leadDays: [30], ...revs(d) });
    expect(draft.status).toBe(400);
    const fileId = await uploadPdf(h, d);
    d = await reload(h, d._id);
    d = (await h.post(`/api/client-documents/${d._id}/files/${fileId}/attach`, { role: 'original', ...revs(d) })).body.document;
    d = (await h.post(`/api/client-documents/${d._id}/record-sent`, { recipient: 'a@b.test', sentAt: new Date(Date.now() - 1000).toISOString(), ...revs(d) })).body.document;
    const base = { enabled: true, versionId: d.currentVersion._id, channels: ['inApp'], recipientIds: [owner.id], leadDays: [30, 7], localTime: '09:00', timezone: 'Asia/Kolkata' };
    expect((await h.put(`/api/client-documents/${d._id}/reminder-settings`, { ...base, channels: ['email'], ...revs(d) })).status).toBe(400);
    expect((await h.put(`/api/client-documents/${d._id}/reminder-settings`, { ...base, recipientIds: [], ...revs(d) })).status).toBe(400);
    const on = await h.put(`/api/client-documents/${d._id}/reminder-settings`, { ...base, ...revs(d) });
    expectStatus(on, 200);
    d = on.body.document;
    expect(d.reminderSettings.enabled).toBe(true);
    const list = await h.a.get(`/api/client-documents/${d._id}/reminders`);
    expectStatus(list, 200);
    const retry = await h.post(`/api/client-documents/${d._id}/reminders/65f0a0a0a0a0a0a0a0a0a0a0/retry`, revs(d));
    expect(retry.status).toBe(409);
    const off = await h.put(`/api/client-documents/${d._id}/reminder-settings`, { enabled: false, ...revs(d) });
    expectStatus(off, 200);
    expect(off.body.document.reminderSettings.enabled).toBe(false);
  });

  it('TC-CDOC-022 @regression comments: add, edit and delete your own comment', async () => {
    const { h, clientId } = await setup();
    const d = await create(h, clientId);
    const add = await h.post(`/api/client-documents/${d._id}/comments`, { text: 'Please review clause 4' });
    expect([200, 201]).toContain(add.status);
    const act = await h.a.get(`/api/client-documents/${d._id}/activity`);
    const c = act.body.activity.find((e: any) => e.action === 'comment');
    expect(c.text).toBe('Please review clause 4');
    expectStatus(await h.put(`/api/client-documents/${d._id}/comments/${c._id}`, { text: 'Clause 4 and 5' }), 200);
    expectStatus(await h.del(`/api/client-documents/${d._id}/comments/${c._id}`, {}), 200);
    expect((await h.del(`/api/client-documents/${d._id}/comments/${c._id}`, {})).status).toBe(404);
    expect((await h.post(`/api/client-documents/${d._id}/comments`, { text: '' })).status).toBe(400);
  });

  it('TC-CDOC-023 @regression unknown document, bad id and other-workspace access are refused', async () => {
    const { h, clientId } = await setup();
    const d = await create(h, clientId);
    expect((await h.a.get('/api/client-documents/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
    expect((await h.a.get('/api/client-documents/nope')).status).toBe(400);
    const stranger = await createOwner();
    expect((await as(stranger.token).get(`/api/client-documents/${d._id}`)).status).toBe(404);
    expect((await h.a.get('/api/client-documents').query({ pageSize: 1000 })).status).toBe(400);
  });

  it('TC-CDOC-024 @regression an Admin member can manage documents', async () => {
    const { owner, clientId } = await setup();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    await create(http(admin.token), clientId, { title: 'Admin-made SOW', category: 'SOW' });
  });
});
