/**
 * Brand assets — kits per client, brand profile (palette / fonts / links), the
 * presigned upload → confirm → attach flow, versions, approval, history
 * restore, idempotency and optimistic locking.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createMember, FULL, READ_ONLY } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(56)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(55)]);
let seq = 0;
const key = () => `idem-${Date.now()}-${++seq}`;

function client(token: string) {
  const a = as(token);
  const send = (method: 'post' | 'put', url: string, body: any = {}, k = key()) =>
    (a as any)[method](url).set('Idempotency-Key', k).send(body);
  return { a, post: (u: string, b?: any, k?: string) => send('post', u, b, k), put: (u: string, b?: any, k?: string) => send('put', u, b, k) };
}

async function setup(token?: string) {
  const owner = await createOwner();
  const t = token ?? owner.token;
  const c = await as(owner.token).post('/api/clients').send({ companyName: 'Stark Industries', contactName: 'Pepper', contactEmail: 'pepper@stark.test' });
  expectStatus(c, 201);
  const clientId = c.body.client?._id ?? c.body._id;
  const kit = await client(owner.token).post('/api/brand-assets/kits', { clientId });
  expectStatus(kit, 201);
  return { owner, clientId, kit: { _id: String(kit.body.kitId), revision: kit.body.revision as number }, http: client(owner.token) };
}

/** upload intent → fake S3 PUT → confirm → attach; returns { kit, assetId, versionId } */
async function addAsset(http: ReturnType<typeof client>, kitId: string, rev: number, o: { category?: string; mime?: string; name?: string; body?: Buffer; meta?: any } = {}) {
  const mime = o.mime ?? 'image/png', body = o.body ?? PNG, name = o.name ?? 'logo.png', category = o.category ?? 'Logo';
  const up = await http.post(`/api/brand-assets/kits/${kitId}/uploads`, { category, fileName: name, mimeType: mime, sizeBytes: body.length, expectedKitRevision: rev });
  expectStatus(up, 200);
  expect(up.body.uploadUrl).toMatch(/^https:\/\/s3\.test\.local/);
  const { getFakeObject: _g, ...s3 } = jest.requireMock('../../src/services/s3Service');
  const fileKey = (await import('../../src/models/BrandAssetUpload')).BrandAssetUpload;
  const u: any = await fileKey.findById(up.body.uploadId ?? up.body._id).lean();
  putFakeObject(u.temporaryKey, body.length, mime, body);
  const conf = await http.a.post(`/api/brand-assets/kits/${kitId}/uploads/${u._id}/confirm`).send({});
  expectStatus(conf, 200);
  const meta = o.meta ?? { title: 'Primary logo', category, ...(category === 'Logo' ? { variation: 'Primary' } : {}), tags: ['main'] };
  const att = await http.post(`/api/brand-assets/kits/${kitId}/assets`, { uploadId: String(u._id), changeNote: 'First upload', expectedKitRevision: rev, ...meta });
  expectStatus(att, 201);
  return att.body;
}

describe('Brand assets — kits & profile', () => {
  it('TC-BRAND-010 @smoke owner creates a kit for a client; it appears in kits and on the client picker', async () => {
    const { owner, clientId, kit } = await setup();
    expect(kit.revision).toBe(1);
    const list = await as(owner.token).get('/api/brand-assets/kits');
    expect(list.body.total).toBe(1);
    expect(list.body.items[0]).toMatchObject({ assetCount: 0, approvedCount: 0, client: { companyName: 'Stark Industries' } });
    const clients = await as(owner.token).get('/api/brand-assets/clients').query({ q: 'stark' });
    expect(String(clients.body.items[0].kitId)).toBe(String(kit._id));
    const byName = await as(owner.token).get('/api/brand-assets/kits').query({ q: 'stark', sort: 'name', clientId });
    expect(byName.body.total).toBe(1);
    const detail = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}`);
    expect(detail.body.client.companyName).toBe('Stark Industries');
  });

  it('TC-BRAND-011 @regression a second kit for the same client is a 409 KIT_EXISTS; unknown client is 404', async () => {
    const { clientId, http } = await setup();
    const dup = await http.post('/api/brand-assets/kits', { clientId });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('KIT_EXISTS');
    expect((await http.post('/api/brand-assets/kits', { clientId: '65f0a0a0a0a0a0a0a0a0a0a0' })).status).toBe(404);
    expect((await http.post('/api/brand-assets/kits', { clientId, junk: 1 })).status).toBe(400);
  });

  it('TC-BRAND-012 @regression the same Idempotency-Key replays; reused with a different body it is a 409', async () => {
    const owner = await createOwner();
    const c = await as(owner.token).post('/api/clients').send({ companyName: 'Wayne Corp', contactName: 'Lucius', contactEmail: 'l@wayne.test' });
    const clientId = c.body.client?._id ?? c.body._id;
    const http = client(owner.token);
    const first = await http.post('/api/brand-assets/kits', { clientId }, 'same-key');
    const again = await http.post('/api/brand-assets/kits', { clientId }, 'same-key');
    expect(again.status).toBe(201);
    expect(String(again.body.kitId)).toBe(String(first.body.kitId));
    const other = await http.post('/api/brand-assets/kits', { clientId, brandName: 'Other' }, 'same-key');
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await as(owner.token).post('/api/brand-assets/kits').send({ clientId })).status).toBe(400);
  });

  it('TC-BRAND-013 @smoke saving the brand profile bumps the revision; stale revisions are 409', async () => {
    const { kit, http } = await setup();
    const profile = {
      brandName: 'Stark', description: 'Iron', usageNotes: 'Keep clear space',
      colors: [{ id: 'c1', name: 'Gold', role: 'primary', hex: '#d4af37' }],
      fonts: [{ id: 'f1', family: 'Inter', role: 'body', sourceUrl: 'https://fonts.example/inter' }],
      referenceLinks: [{ id: 'r1', title: 'Site', url: 'https://stark.test' }],
      expectedKitRevision: kit.revision,
    };
    const res = await http.put(`/api/brand-assets/kits/${kit._id}/profile`, profile);
    expectStatus(res, 200);
    expect(res.body.revision).toBe(2);
    const saved = await http.a.get(`/api/brand-assets/kits/${kit._id}`);
    expect(saved.body.colors[0].hex).toBe('#D4AF37');
    expect(saved.body.brandName).toBe('Stark');
    const stale = await http.put(`/api/brand-assets/kits/${kit._id}/profile`, profile);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('REVISION_CONFLICT');
  });

  it.each([
    ['bad hex', { colors: [{ id: 'c1', name: 'x', hex: 'gold' }] }],
    ['duplicate ids', { colors: [{ id: 'c1', name: 'a', hex: '#000000' }, { id: 'c1', name: 'b', hex: '#FFFFFF' }] }],
    ['http link', { referenceLinks: [{ id: 'r', title: 't', url: 'http://insecure.test' }] }],
    ['missing link url', { referenceLinks: [{ id: 'r', title: 't' }] }],
    ['credentials in url', { fonts: [{ id: 'f', family: 'Inter', sourceUrl: 'https://u:p@x.test' }] }],
    ['unknown entry key', { colors: [{ id: 'c1', name: 'x', hex: '#000000', evil: 1 }] }],
    ['no revision', { expectedKitRevision: undefined }],
  ])('TC-BRAND-014 @regression profile validation rejects %s', async (_l, patch) => {
    const { kit, http } = await setup();
    const res = await http.put(`/api/brand-assets/kits/${kit._id}/profile`, { brandName: 'Stark', expectedKitRevision: kit.revision, ...patch });
    expect(res.status).toBe(400);
  });

  it('TC-BRAND-015 @regression archived kits are read-only until restored and listed under archived=true', async () => {
    const { owner, kit, http } = await setup();
    const arch = await http.post(`/api/brand-assets/kits/${kit._id}/archive`, { expectedKitRevision: kit.revision });
    expectStatus(arch, 200);
    expect((await as(owner.token).get(`/api/brand-assets/kits/${kit._id}`)).body.archivedAt).toBeTruthy();
    expect((await as(owner.token).get('/api/brand-assets/kits')).body.total).toBe(0);
    expect((await as(owner.token).get('/api/brand-assets/kits').query({ archived: 'true' })).body.total).toBe(1);
    const edit = await http.put(`/api/brand-assets/kits/${kit._id}/profile`, { brandName: 'x', expectedKitRevision: arch.body.revision });
    expect(edit.status).toBe(409);
    expect(edit.body.code).toBe('ARCHIVED');
    const back = await http.post(`/api/brand-assets/kits/${kit._id}/restore`, { expectedKitRevision: arch.body.revision });
    expectStatus(back, 200);
    expect((await as(owner.token).get(`/api/brand-assets/kits/${kit._id}`)).body.archivedAt).toBeNull();
  });

  it('TC-BRAND-016 @regression invalid sort, pagination and ids are 400/404', async () => {
    const { owner, kit } = await setup();
    expect((await as(owner.token).get('/api/brand-assets/kits').query({ sort: 'random' })).status).toBe(400);
    expect((await as(owner.token).get('/api/brand-assets/kits').query({ limit: 500 })).status).toBe(400);
    expect((await as(owner.token).get('/api/brand-assets/kits/not-an-id')).status).toBe(400);
    expect((await as(owner.token).get('/api/brand-assets/kits/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
    expect((await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/history/65f0a0a0a0a0a0a0a0a0a0a0`)).status).toBe(404);
  });
});

describe('Brand assets — files, versions & history', () => {
  it('TC-BRAND-020 @smoke upload → confirm → attach creates a Draft asset; approve it and set it as the primary logo', async () => {
    const { owner, kit, http } = await setup();
    const added = await addAsset(http, kit._id, kit.revision);
    expect(added.assetId).toBeTruthy();
    const assets = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/assets`);
    expect(assets.body.total).toBe(1);
    const detail = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}`);
    expectStatus(detail, 200);
    const asset = detail.body.asset ?? detail.body;
    const appr = await http.post(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/status`, {
      versionId: String(added.versionId), status: 'Approved', expectedKitRevision: added.revision, expectedAssetRevision: asset.revision,
    });
    expectStatus(appr, 200);
    const approved = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/assets`).query({ status: 'Approved', category: 'Logo', variation: 'Primary', tag: 'main', q: 'logo' });
    expect(approved.body.total).toBe(1);
    const prof = await http.put(`/api/brand-assets/kits/${kit._id}/profile`, { brandName: 'Stark', primaryLogoAssetId: String(added.assetId), expectedKitRevision: appr.body.revision });
    expectStatus(prof, 200);
    const d = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}`);
    expect(d.body).toMatchObject({ assetCount: 1, approvedCount: 1 });
  });

  it('TC-BRAND-021 @regression download links: attachment always, inline preview for images/PDF only', async () => {
    const { kit, http } = await setup();
    const added = await addAsset(http, kit._id, kit.revision);
    const base = `/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/versions/${added.versionId}/url`;
    const dl = await http.a.get(base);
    expectStatus(dl, 200);
    expect(dl.body).toMatchObject({ expiresIn: 300 });
    expect(dl.body.url).toContain('attachment');
    expect((await http.a.get(base).query({ preview: 'true' })).body.url).toContain('inline');
    const font = await addAsset(http, kit._id, added.revision, { category: 'Font', mime: 'font/woff2', name: 'inter.woff2', body: Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(60)]), meta: { title: 'Inter', category: 'Font' } });
    const fontUrl = `/api/brand-assets/kits/${kit._id}/assets/${font.assetId}/versions/${font.versionId}/url`;
    const prev = await http.a.get(fontUrl).query({ preview: 'true' });
    expect(prev.status).toBe(400);
    expect(prev.body.code).toBe('PREVIEW_UNSUPPORTED');
    expect((await http.a.get(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/versions/65f0a0a0a0a0a0a0a0a0a0a0/url`)).status).toBe(404);
  });

  it('TC-BRAND-022 @regression replacing a file creates version 2 and lists both versions', async () => {
    const { owner, kit, http } = await setup();
    const added = await addAsset(http, kit._id, kit.revision);
    const a1 = (await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}`)).body;
    const asset = a1.asset ?? a1;
    const up = await http.post(`/api/brand-assets/kits/${kit._id}/uploads`, { assetId: String(added.assetId), fileName: 'logo-v2.png', mimeType: 'image/png', sizeBytes: PNG.length, expectedKitRevision: added.revision, expectedAssetRevision: asset.revision });
    expectStatus(up, 200);
    const { BrandAssetUpload } = await import('../../src/models/BrandAssetUpload');
    const u: any = await BrandAssetUpload.findById(up.body.uploadId ?? up.body._id).lean();
    expect(u.purpose).toBe('replacement');
    putFakeObject(u.temporaryKey, PNG.length, 'image/png', PNG);
    expectStatus(await http.a.post(`/api/brand-assets/kits/${kit._id}/uploads/${u._id}/confirm`).send({}), 200);
    const rep = await http.post(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/versions`, { uploadId: String(u._id), changeNote: 'Refreshed', expectedKitRevision: added.revision, expectedAssetRevision: asset.revision });
    expectStatus(rep, 201);
    const versions = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/versions`);
    expect(versions.body.total ?? versions.body.items.length).toBe(2);
  });

  it('TC-BRAND-023 @regression confirm rejects bytes that do not match the declared type or size', async () => {
    const { kit, http } = await setup();
    const up = await http.post(`/api/brand-assets/kits/${kit._id}/uploads`, { category: 'Guidelines', fileName: 'guide.pdf', mimeType: 'application/pdf', sizeBytes: PDF.length, expectedKitRevision: kit.revision });
    expectStatus(up, 200);
    const { BrandAssetUpload } = await import('../../src/models/BrandAssetUpload');
    const u: any = await BrandAssetUpload.findById(up.body.uploadId ?? up.body._id).lean();
    const confirm = () => http.a.post(`/api/brand-assets/kits/${kit._id}/uploads/${u._id}/confirm`).send({});
    expect((await confirm()).body.code).toBe('FILE_MISMATCH'); // nothing uploaded yet
    putFakeObject(u.temporaryKey, PDF.length, 'application/pdf', PNG); // PNG bytes declared as PDF
    const bad = await confirm();
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('FILE_MISMATCH');
    putFakeObject(u.temporaryKey, PDF.length, 'application/pdf', PDF);
    expectStatus(await confirm(), 200);
    expectStatus(await confirm(), 200); // already confirmed → idempotent
    const cancel = await http.a.post(`/api/brand-assets/kits/${kit._id}/uploads/${u._id}/cancel`).send({});
    expectStatus(cancel, 200);
  });

  it.each([
    ['logo that is not an image', { category: 'Logo', fileName: 'logo.pdf', mimeType: 'application/pdf', sizeBytes: 10 }],
    ['guidelines that are not a PDF', { category: 'Guidelines', fileName: 'g.png', mimeType: 'image/png', sizeBytes: 10 }],
    ['font that is not a font', { category: 'Font', fileName: 'f.png', mimeType: 'image/png', sizeBytes: 10 }],
    ['reference that is a font', { category: 'VisualReference', fileName: 'f.ttf', mimeType: 'font/ttf', sizeBytes: 10 }],
    ['extension / type mismatch', { category: 'Other', fileName: 'x.exe', mimeType: 'image/png', sizeBytes: 10 }],
    ['path in file name', { category: 'Other', fileName: '../x.png', mimeType: 'image/png', sizeBytes: 10 }],
    ['zero size', { category: 'Other', fileName: 'x.png', mimeType: 'image/png', sizeBytes: 0 }],
    ['unknown category', { category: 'Memes', fileName: 'x.png', mimeType: 'image/png', sizeBytes: 10 }],
  ])('TC-BRAND-024 @regression upload intent rejects a %s', async (_l, body) => {
    const { kit, http } = await setup();
    const res = await http.post(`/api/brand-assets/kits/${kit._id}/uploads`, { ...body, expectedKitRevision: kit.revision });
    expect(res.status).toBe(400);
  });

  it('TC-BRAND-025 @regression oversize files are 413 FILE_TOO_LARGE', async () => {
    const { kit, http } = await setup();
    const res = await http.post(`/api/brand-assets/kits/${kit._id}/uploads`, { category: 'Other', fileName: 'x.png', mimeType: 'image/png', sizeBytes: 26 * 1024 * 1024, expectedKitRevision: kit.revision });
    expect(res.body).toEqual(expect.objectContaining({ code: 'FILE_TOO_LARGE' }));
    expect(res.status).toBe(413);
  });

  it('TC-BRAND-026 @regression edit metadata, archive/restore an asset, deprecate a version', async () => {
    const { owner, kit, http } = await setup();
    const added = await addAsset(http, kit._id, kit.revision);
    const getAsset = async () => { const r = (await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}`)).body; return r.asset ?? r; };
    let a = await getAsset();
    const edit = await http.put(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}`, { title: 'Mono logo', category: 'Logo', variation: 'Other', customVariation: 'Gold foil', tags: ['print'], sourceUrl: 'https://drive.test/x', expectedKitRevision: added.revision, expectedAssetRevision: a.revision });
    expectStatus(edit, 200);
    a = await getAsset();
    expect(a.title).toBe('Mono logo');
    const badVar = await http.put(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}`, { title: 'x', category: 'Logo', variation: 'Sparkly', expectedKitRevision: edit.body.revision, expectedAssetRevision: a.revision });
    expect(badVar.status).toBe(400);
    const dep = await http.post(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/status`, { versionId: String(added.versionId), status: 'Deprecated', expectedKitRevision: edit.body.revision, expectedAssetRevision: a.revision });
    expectStatus(dep, 200);
    a = await getAsset();
    const wrong = await http.post(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/status`, { versionId: String(added.versionId), status: 'Draft', expectedKitRevision: dep.body.revision, expectedAssetRevision: a.revision });
    expect(wrong.status).toBe(400);
    const arch = await http.post(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/archive`, { expectedKitRevision: dep.body.revision, expectedAssetRevision: a.revision });
    expectStatus(arch, 200);
    expect((await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/assets`).query({ archived: 'true' })).body.total).toBe(1);
    a = await getAsset();
    const rest = await http.post(`/api/brand-assets/kits/${kit._id}/assets/${added.assetId}/restore`, { expectedKitRevision: arch.body.revision, expectedAssetRevision: a.revision });
    expectStatus(rest, 200);
  });

  it('TC-BRAND-027 @regression history and activity record every change; a revision can be restored', async () => {
    const { owner, kit, http } = await setup();
    const p = await http.put(`/api/brand-assets/kits/${kit._id}/profile`, { brandName: 'Renamed', expectedKitRevision: kit.revision });
    expectStatus(p, 200);
    const hist = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/history`);
    expectStatus(hist, 200);
    expect(hist.body.items.length).toBeGreaterThanOrEqual(2);
    const act = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/activity`);
    expectStatus(act, 200);
    const first = hist.body.items[hist.body.items.length - 1];
    const one = await as(owner.token).get(`/api/brand-assets/kits/${kit._id}/history/${first._id}`);
    expectStatus(one, 200);
    const restore = await http.post(`/api/brand-assets/kits/${kit._id}/history/${first._id}/restore`, { changeNote: 'Undo rename', expectedKitRevision: p.body.revision });
    expectStatus(restore, 200);
    expect((await as(owner.token).get(`/api/brand-assets/kits/${kit._id}`)).body.brandName).toBe('Stark Industries');
  });

  it('TC-BRAND-028 @regression an Admin-level member manages brand assets; a plain member is refused', async () => {
    const { owner, kit } = await setup();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expectStatus(await client(admin.token).put(`/api/brand-assets/kits/${kit._id}/profile`, { brandName: 'By admin', expectedKitRevision: kit.revision }), 200);
    const plainMember = await createMember(owner, {});
    expect((await as(plainMember.token).get('/api/brand-assets/kits')).status).toBe(403);
  });

  it('TC-BRAND-030 @regression a member granted "brandAssets" can use it (module-key casing)', async () => {
    const { owner, kit } = await setup();
    const viewer = await createMember(owner, { permissions: { brandAssets: READ_ONLY, clients: READ_ONLY } });
    expectStatus(await as(viewer.token).get('/api/brand-assets/kits'), 200);
    expect((await client(viewer.token).put(`/api/brand-assets/kits/${kit._id}/profile`, { brandName: 'x', expectedKitRevision: kit.revision })).status).toBe(403);
    const editor = await createMember(owner, { permissions: { brandAssets: FULL, clients: FULL } });
    expectStatus(await client(editor.token).put(`/api/brand-assets/kits/${kit._id}/profile`, { brandName: 'By editor', expectedKitRevision: kit.revision }), 200);
  });

  it('TC-BRAND-029 @regression anonymous callers are refused', async () => {
    expect((await api().get('/api/brand-assets/kits')).status).toBe(401);
  });
});
