/**
 * SEO & AI visibility: public sitemap/robots/llms endpoints served from generated snapshots, regeneration when
 * content changes, and the admin draft → approve → publish → rollback workflow with audit, RBAC and last-known-good.
 */
import mongoose from 'mongoose';
import { api, as, expectStatus } from '../helpers/api';
import { createSuperAdmin } from '../helpers/factories';
import { signToken } from '../../src/controllers/auth';
import AdminStaff from '../../src/models/AdminStaff';
import BlogPost from '../../src/models/BlogPost';
import BlogAuthor from '../../src/models/BlogAuthor';
import GlossaryTerm from '../../src/models/GlossaryTerm';
import SeoVisibility from '../../src/models/SeoVisibility';
import SeoFileSnapshot from '../../src/models/SeoFileSnapshot';
import * as svc from '../../src/services/seoVisibility/service';

const oid = () => new mongoose.Types.ObjectId();

async function makeStaff(permissions: Record<string, any>) {
  const [s] = await AdminStaff.insertMany([{ name: `Staff ${Math.random().toString(36).slice(2, 6)}`, email: `s${Math.random().toString(36).slice(2)}@x.com`, password: 'x', type: 'staff', permissions, createdBy: oid() }]);
  return { id: String(s._id), token: signToken(String(s._id), { accountType: 'staff', tv: 0 }) };
}
async function makePost(over: any = {}) {
  const author = await (await BlogAuthor.findOne()) ?? (await BlogAuthor.create({ name: 'Dana Frost', position: 'Editor', createdBy: oid() } as any));
  return BlogPost.create({ title: 'Hello', slug: 'hello', excerpt: 'x', content: '<p>x</p>', author: author._id, createdBy: oid(), status: 'published', publishedAt: new Date('2026-10-01'), ...over });
}
const get = (path: string) => api().get(path).buffer(true).parse((res, cb) => { let d = ''; res.setEncoding('utf8'); res.on('data', (c: string) => (d += c)); res.on('end', () => cb(null, d)); });

describe('public endpoints', () => {
  it('TC-SEOV-001 @smoke robots.txt and the sitemap index are served with correct types, ETag and cache headers', async () => {
    const robots = await get('/robots.txt');
    expectStatus(robots as any, 200);
    expect(robots.headers['content-type']).toMatch(/text\/plain/);
    expect(robots.headers['cache-control']).toContain('max-age=300');
    expect(robots.text ?? robots.body).toContain('Sitemap: https://cubigent.com/sitemap.xml');
    const idx = await get('/sitemap.xml');
    expect(idx.headers['content-type']).toMatch(/application\/xml/);
    const body = String(idx.body);
    expect(body).toContain('<sitemapindex');      // index of one child sitemap per category
    expect(body).toContain('<loc>https://cubigent.com/sitemap-pages-products.xml</loc>');
    expect(body).toContain('<loc>https://cubigent.com/sitemap-tools-finance.xml</loc>');
    expect(body).toContain('<?xml-stylesheet type="text/css" href="/sitemap.css"?>');
    const etag = idx.headers.etag;
    expect(etag).toBeTruthy();
    const again = await api().get('/sitemap.xml').set('If-None-Match', etag);
    expect(again.status).toBe(304);
    expect((await get('/sitemap-pages-products.xml')).status).toBe(200);
    const old = await api().get('/sitemap-pages.xml');   // the previous flat child names redirect to the index
    expect(old.status).toBe(301);
    expect(old.headers.location).toBe('/sitemap.xml');
    expect((await api().get('/sitemap-nope.xml')).status).toBe(404);
  });

  it('TC-SEOV-002 category sitemaps leave out noindex, redirect and duplicate pages; tool URLs have trailing slashes', async () => {
    const all = (await Promise.all(['company', 'products', 'industries'].map((g) => get(`/sitemap-pages-${g}.xml`)))).map((r) => String(r.body)).join('')
      + String((await get('/sitemap-tools-finance.xml')).body);
    for (const bad of ['/legal/privacy-policy', '/pricing<', '/products<', '/sitemap<', '/old<']) expect(all).not.toContain(bad);
    expect(all).toContain('https://cubigent.com/products/crm</loc>');
    expect(all).toContain('https://cubigent.com/resources/free-tools/gst-calculator/</loc>');
    expect((all.match(/<loc>/g) || []).length).toBeGreaterThan(30);
  });

  it('TC-SEOV-003 llms.txt is a curated map built from the same eligible set', async () => {
    const t = String((await get('/llms.txt')).body);
    expect(t.startsWith('# Cubigent')).toBe(true);
    expect(t).toContain('(https://cubigent.com/products/crm)');
    expect(t).not.toContain('/legal/');
    expect((await api().get('/llms-full.txt')).status).toBe(404); // optional, off by default
  });

  it('TC-SEOV-004 legacy sitemap names redirect permanently to the index', async () => {
    const r = await api().get('/blog-post-sitemap.xml');
    expect(r.status).toBe(301);
    expect(r.headers.location).toBe('/sitemap.xml');
  });
});

describe('dynamic content', () => {
  it('TC-SEOV-005 @smoke published blog posts and glossary terms appear after regeneration; drafts and unpublished do not', async () => {
    const published = await makePost({ slug: 'live-post' });
    await makePost({ slug: 'draft-post', status: 'draft', title: 'Draft' });
    await GlossaryTerm.create({ title: 'CRM', slug: 'crm', excerpt: 'x', content: '<p>x</p>', createdBy: oid(), status: 'published', publishedAt: new Date() });
    expect((await svc.regenerate('test')).ok).toBe(true);
    expect(String((await get('/sitemap.xml')).body)).toContain('sitemap-blog-general.xml');
    const all = String((await get('/sitemap-blog-general.xml')).body);
    expect(all).toContain('https://cubigent.com/blog/live-post</loc><lastmod>');
    expect(all).not.toContain('draft-post');
    expect(String((await get('/sitemap-glossary-general.xml')).body)).toContain('/glossary/crm</loc>');

    published.status = 'draft';
    await published.save(); // unpublish → hook marks the files dirty
    await new Promise((r) => setTimeout(r, 200));
    expect((await SeoVisibility.findOne({ key: 'default' }))!.dirtyAt).toBeTruthy();
    const ran = await svc.runIfNeeded();
    expect(ran?.ok).toBe(true);
    expect((await api().get('/sitemap-blog-general.xml')).status).toBe(404); // no published posts → no empty sitemap
    expect(String((await get('/sitemap.xml')).body)).not.toContain('sitemap-blog-');
  });

  it('TC-SEOV-006 slug change and deletion are reflected on the next run; scheduled-in-future posts are not listed', async () => {
    const p = await makePost({ slug: 'old-slug' });
    await makePost({ slug: 'future', publishedAt: new Date(Date.now() + 86400000) });
    await svc.regenerate('t');
    expect(String((await get('/sitemap-blog-general.xml')).body)).toContain('/blog/old-slug<');
    expect(String((await get('/sitemap-blog-general.xml')).body)).not.toContain('/blog/future<');
    p.slug = 'new-slug';
    await p.save();
    await svc.regenerate('t');
    const b = String((await get('/sitemap-blog-general.xml')).body);
    expect(b).toContain('/blog/new-slug<');
    expect(b).not.toContain('/blog/old-slug<');
    await BlogPost.deleteOne({ _id: p._id });
    await svc.regenerate('t');
    expect((await api().get('/sitemap-blog-general.xml')).status).toBe(404);
  });

  it('TC-SEOV-007 a failed generation keeps serving the last known good files and records the error', async () => {
    await svc.regenerate('first');
    const before = String((await get('/robots.txt')).body);
    // Corrupt the PUBLISHED config so the new robots.txt would block everything → validation must refuse it.
    await SeoVisibility.updateOne({ key: 'default' }, { $set: { 'published.robots.sharedDisallow': ['/'] } });
    const res = await svc.regenerate('bad');
    expect(res.ok).toBe(false);
    expect(String((await get('/robots.txt')).body)).toBe(before);
    const doc = await SeoVisibility.findOne({ key: 'default' });
    expect(doc!.lastGenerationOk).toBe(false);
    expect(doc!.lastGenerationError).toBeTruthy();
  });

  it('TC-SEOV-008 only the active generation and one previous generation are kept', async () => {
    for (let i = 0; i < 4; i++) await svc.regenerate(`r${i}`);
    const gens = await SeoFileSnapshot.distinct('generation');
    expect(gens.length).toBeLessThanOrEqual(2);
  });
});

describe('admin workflow', () => {
  it('TC-SEOV-009 @smoke anonymous 401; staff without permission 403; read-only staff cannot edit', async () => {
    expect((await api().get('/api/seo-visibility')).status).toBe(401);
    const nobody = await makeStaff({});
    expect((await as(nobody.token).get('/api/seo-visibility')).status).toBe(403);
    const reader = await makeStaff({ seoVisibility: { read: true } });
    expectStatus(await as(reader.token).get('/api/seo-visibility'), 200);
    expect((await as(reader.token).put('/api/seo-visibility/draft').send({ robots: { agents: { GPTBot: 'block' } } })).status).toBe(403);
    expect((await as(reader.token).post('/api/seo-visibility/publish').send({})).status).toBe(403);
  });

  it('TC-SEOV-010 @smoke draft → preview → publish changes robots.txt; audit stores before/after; history lists the version', async () => {
    const sa = as((await createSuperAdmin()).token);
    const d = await sa.put('/api/seo-visibility/draft').send({ robots: { agents: { GPTBot: 'block' } } });
    expectStatus(d, 200);
    expect(d.body.diff).toEqual([{ path: 'robots.agents.GPTBot', before: 'default', after: 'block' }]);
    // live files unchanged until published
    expect(String((await get('/robots.txt')).body)).not.toContain('GPTBot');
    const pv = await sa.get('/api/seo-visibility/preview?file=robots.txt');
    expect(pv.body.usingDraft).toBe(true);
    expect(pv.body.file.body).toContain('User-agent: GPTBot\nDisallow: /');
    const pub = await sa.post('/api/seo-visibility/publish').send({ note: 'Block GPTBot training' });
    expectStatus(pub, 200);
    expect(pub.body.version).toBe(2);
    expect(String((await get('/robots.txt')).body)).toContain('User-agent: GPTBot\nDisallow: /');
    const audit = await sa.get('/api/seo-visibility/audit');
    const entry = audit.body.items.find((a: any) => a.action === 'publish');
    expect(entry.before.robots.agents.GPTBot).toBe('default');
    expect(entry.after.robots.agents.GPTBot).toBe('block');
    expect(entry.note).toBe('Block GPTBot training');
    const revs = await sa.get('/api/seo-visibility/revisions');
    expect(revs.body.revisions.map((r: any) => r.version)).toEqual([2, 1]);
  });

  it('TC-SEOV-011 invalid settings are rejected with the list of problems and nothing is stored', async () => {
    const sa = as((await createSuperAdmin()).token);
    const r = await sa.put('/api/seo-visibility/draft').send({ robots: { sharedDisallow: ['/'], agents: { Nope: 'block' } } });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('INVALID_CONFIG');
    expect(r.body.details.length).toBe(2);
    expect((await sa.get('/api/seo-visibility')).body.draft).toBeNull();
    expect((await sa.post('/api/seo-visibility/publish').send({})).status).toBe(409); // no draft
  });

  it('TC-SEOV-012 staff cannot approve their own draft; a different approver can; super admin may publish directly', async () => {
    const editor = await makeStaff({ seoVisibility: { read: true, update: true, publish: true } });
    const approver = await makeStaff({ seoVisibility: { read: true, publish: true } });
    await as(editor.token).put('/api/seo-visibility/draft').send({ robots: { agents: { ClaudeBot: 'allow' } } });
    const self = await as(editor.token).post('/api/seo-visibility/publish').send({});
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_APPROVAL');
    expectStatus(await as(approver.token).post('/api/seo-visibility/publish').send({}), 200);
    const sa = as((await createSuperAdmin()).token);
    await sa.put('/api/seo-visibility/draft').send({ robots: { agents: { ClaudeBot: 'default' } } });
    expectStatus(await sa.post('/api/seo-visibility/publish').send({}), 200);
  });

  it('TC-SEOV-013 rollback restores an earlier version as a new version, regenerates files and is audited; live version cannot be "restored"', async () => {
    const sa = as((await createSuperAdmin()).token);
    await sa.put('/api/seo-visibility/draft').send({ robots: { agents: { GPTBot: 'block' } } });
    await sa.post('/api/seo-visibility/publish').send({});
    expect(String((await get('/robots.txt')).body)).toContain('GPTBot');
    const rb = await sa.post('/api/seo-visibility/revisions/1/rollback').send({ note: 'Undo' });
    expectStatus(rb, 200);
    expect(rb.body).toMatchObject({ version: 3, restoredFrom: 1 });
    expect(String((await get('/robots.txt')).body)).not.toContain('GPTBot');
    expect((await sa.post('/api/seo-visibility/revisions/3/rollback').send({})).status).toBe(409);
    expect((await sa.post('/api/seo-visibility/revisions/99/rollback').send({})).status).toBe(404);
    expect((await sa.post('/api/seo-visibility/revisions/abc/rollback').send({})).status).toBe(400);
    const detail = await sa.get('/api/seo-visibility/revisions/2');
    expect(detail.body.diffFromLive).toEqual([{ path: 'robots.agents.GPTBot', before: 'default', after: 'block' }]);
    const actions = (await sa.get('/api/seo-visibility/audit')).body.items.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['rollback', 'publish', 'draft.save']));
  });

  it('TC-SEOV-014 a stale draft (live version moved on) cannot be published; discard clears the draft', async () => {
    const sa = as((await createSuperAdmin()).token);
    await sa.put('/api/seo-visibility/draft').send({ robots: { agents: { GPTBot: 'block' } } });
    await SeoVisibility.updateOne({ key: 'default' }, { $set: { publishedVersion: 5 } });
    await svc.getDoc();
    const r = await sa.post('/api/seo-visibility/publish').send({});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('STALE_DRAFT');
    expectStatus(await sa.delete('/api/seo-visibility/draft'), 200);
    expect((await sa.get('/api/seo-visibility')).body.draft).toBeNull();
  });

  it('TC-SEOV-015 manual regenerate, status health and extra/excluded sitemap paths flow through to the files', async () => {
    const sa = as((await createSuperAdmin()).token);
    await sa.put('/api/seo-visibility/draft').send({ sitemap: { extraPaths: ['/new-landing'], excludePaths: { '/about': 'hidden' } } });
    await sa.post('/api/seo-visibility/publish').send({});
    const pages = String((await get('/sitemap-pages-company.xml')).body); // root-level pages live in the company group
    expect(pages).toContain('https://cubigent.com/new-landing</loc>');
    expect(pages).not.toContain('https://cubigent.com/about</loc>');
    const rg = await sa.post('/api/seo-visibility/regenerate').send({});
    expectStatus(rg, 200);
    const st = await sa.get('/api/seo-visibility');
    expect(st.body.health.lastGenerationOk).toBe(true);
    expect(st.body.files.map((f: any) => f.name)).toEqual(expect.arrayContaining(['sitemap.xml', 'robots.txt', 'llms.txt']));
  });
});
