/**
 * Field-visit attachments (upload intent → S3 → confirm with byte sniffing →
 * download link → remove) and the blog auto-publish scheduler.
 */
import mongoose from 'mongoose';
import { as, expectStatus } from '../helpers/api';
import { createOwner, createSuperAdmin } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';
import FileAsset from '../../src/models/FileAsset';
import BlogPost from '../../src/models/BlogPost';
import BlogPostRevision from '../../src/models/BlogPostRevision';
import { publishDuePosts, getScheduleSummary, claimNextDuePost, OVERDUE_GRACE_MS } from '../../src/services/blogScheduler';

const MIN = 60000;
const at = (m: number) => new Date(Math.ceil(Date.now() / MIN) * MIN + m * MIN).toISOString();
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(55)]);
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(56)]);

async function visit() {
  const owner = await createOwner();
  const t = as(owner.token);
  const lead = await t.post('/api/leads').send({ name: 'Rohit Retail', phone: '9876543210', countryIso: 'IN' });
  const v = await t.post('/api/field-sales/visits').send({
    recordModel: 'Lead', recordId: lead.body.lead?._id ?? lead.body._id, ownerId: owner.id, ownerModel: 'User',
    scheduledStart: at(60), scheduledEnd: at(120), purpose: 'Demo', address: 'Connaught Place, New Delhi', expectedOutcome: 'Order',
  });
  expectStatus(v, 201);
  return { t, id: v.body._id as string };
}

describe('Field visit attachments', () => {
  it('TC-FSVF-001 @smoke upload → confirm → list → download → remove', async () => {
    const { t, id } = await visit();
    const up = await t.post(`/api/field-sales/visits/${id}/files`).send({ fileName: 'quote.pdf', mimeType: 'application/pdf', sizeBytes: PDF.length });
    expectStatus(up, 201);
    expect(up.body.uploadUrl).toMatch(/^https:/);
    const f: any = await FileAsset.findById(up.body.fileId).lean();
    const base = `/api/field-sales/visits/${id}/files/${up.body.fileId}`;
    expect((await t.post(`${base}/confirm`).send({})).status).toBe(400); // not uploaded yet
    putFakeObject(f.key, PDF.length, 'application/pdf', PDF);
    expectStatus(await t.post(`${base}/confirm`).send({}), 200);
    expectStatus(await t.post(`${base}/confirm`).send({}), 200); // idempotent
    const list = await t.get(`/api/field-sales/visits/${id}/files`);
    expect(list.body.map((x: any) => x.originalName)).toEqual(['quote.pdf']);
    const url = await t.post(`${base}/url`).send({});
    expectStatus(url, 200);
    expect(url.body.url).toMatch(/^https:/);
    expect((await t.post(`${base}/explode`).send({})).status).toBe(400);
    expectStatus(await t.post(`${base}/remove`).send({}), 200);
    expect((await t.get(`/api/field-sales/visits/${id}/files`)).body).toEqual([]);
    expect((await t.post(`${base}/url`).send({})).status).toBe(404);
  });

  it('TC-FSVF-002 @regression bad types, empty files and disguised content are rejected', async () => {
    const { t, id } = await visit();
    expect((await t.post(`/api/field-sales/visits/${id}/files`).send({ fileName: 'x.exe', mimeType: 'application/x-msdownload', sizeBytes: 10 })).status).toBe(400);
    expect((await t.post(`/api/field-sales/visits/${id}/files`).send({ fileName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 0 })).status).toBe(400);
    const up = await t.post(`/api/field-sales/visits/${id}/files`).send({ fileName: 'photo.png', mimeType: 'image/png', sizeBytes: PNG.length });
    const f: any = await FileAsset.findById(up.body.fileId).lean();
    const base = `/api/field-sales/visits/${id}/files/${up.body.fileId}`;
    putFakeObject(f.key, PNG.length + 1, 'image/png', PNG);
    expect((await t.post(`${base}/confirm`).send({})).status).toBe(400); // size mismatch
    putFakeObject(f.key, PNG.length, 'image/png', PDF);
    expect((await t.post(`${base}/confirm`).send({})).status).toBe(400); // PDF bytes named .png
    expect((await t.post(`${base}/url`).send({})).status).toBe(400); // not confirmed
    putFakeObject(f.key, PNG.length, 'image/png', PNG);
    expectStatus(await t.post(`${base}/confirm`).send({}), 200);
    expect((await t.post(`/api/field-sales/visits/${id}/files/65f0a0a0a0a0a0a0a0a0a0a0/confirm`).send({})).status).toBe(404);
  });
});

describe('Blog scheduler', () => {
  async function post(o: Record<string, any>) {
    const sa = await createSuperAdmin();
    return BlogPost.create({ title: o.slug, slug: o.slug, content: '<p>x</p>', status: 'scheduled', author: new mongoose.Types.ObjectId(), createdBy: sa.id, updatedBy: sa.id, ...o });
  }

  it('TC-BLOGSCH-001 @smoke due posts are published oldest-first with a history entry; future posts wait', async () => {
    const now = new Date();
    await post({ slug: 'second', scheduledAt: new Date(now.getTime() - 60_000) });
    await post({ slug: 'first', scheduledAt: new Date(now.getTime() - 120_000) });
    await post({ slug: 'later', scheduledAt: new Date(now.getTime() + 3600_000) });
    const r = await publishDuePosts({ now });
    expect(r).toEqual({ published: 2, failed: 0, slugs: ['first', 'second'] });
    expect((await BlogPost.findOne({ slug: 'first' }).lean() as any)).toMatchObject({ status: 'published' });
    expect(await BlogPostRevision.countDocuments({ action: 'status_changed' })).toBe(2);
    expect(await claimNextDuePost(now)).toBeNull();
    const summary = await getScheduleSummary(now);
    expect(summary.overdue).toBe(0);
    expect(summary.nextAt).toBeTruthy();
  });

  it('TC-BLOGSCH-002 @regression the batch limit caps one run; overdue posts are reported', async () => {
    const now = new Date();
    for (let i = 0; i < 3; i++) await post({ slug: `p${i}`, scheduledAt: new Date(now.getTime() - OVERDUE_GRACE_MS - 1000 * (i + 1)) });
    expect((await getScheduleSummary(now)).overdue).toBe(3);
    expect((await publishDuePosts({ now, limit: 2 })).published).toBe(2);
    expect((await publishDuePosts({ now, limit: 0 })).published).toBe(1);
    expect(await getScheduleSummary(now)).toEqual({ overdue: 0, nextAt: null });
  });
});
