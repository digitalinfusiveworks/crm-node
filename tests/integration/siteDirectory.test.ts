/**
 * Public site directory (GET /api/public/sitemap): the data behind the website's /sitemap page.
 */
import mongoose from 'mongoose';
import { api, expectStatus } from '../helpers/api';
import BlogPost from '../../src/models/BlogPost';
import BlogAuthor from '../../src/models/BlogAuthor';
import BlogCategory from '../../src/models/BlogCategory';
import GlossaryTerm from '../../src/models/GlossaryTerm';
import GlossaryCategory from '../../src/models/GlossaryCategory';
import { resetSiteDirectoryCache } from '../../src/services/siteDirectory';

const oid = () => new mongoose.Types.ObjectId();

async function seed() {
  const author = await BlogAuthor.create({ name: 'Dana Frost', position: 'Editor', createdBy: oid() } as any);
  const blogCat = await BlogCategory.create({ name: 'CRM Guides', slug: 'crm-guides', createdBy: oid() });
  const glossCat = await GlossaryCategory.create({ name: 'Sales Terms', slug: 'sales-terms', createdBy: oid() });
  const base = { excerpt: 'x', content: '<p>x</p>', author: author._id, createdBy: oid(), publishedAt: new Date('2026-10-01') };
  await BlogPost.create({ ...base, title: 'Live post', slug: 'live-post', status: 'published', category: blogCat._id });
  await BlogPost.create({ ...base, title: 'Draft post', slug: 'draft-post', status: 'draft', category: blogCat._id });
  await BlogPost.create({ ...base, title: 'Future post', slug: 'future-post', status: 'published', publishedAt: new Date(Date.now() + 86_400_000) });
  await GlossaryTerm.create({ title: 'Lead', slug: 'lead', excerpt: 'x', content: '<p>x</p>', createdBy: oid(), status: 'published', publishedAt: new Date('2026-10-01'), category: glossCat._id } as any);
  await GlossaryTerm.create({ title: 'Hidden', slug: 'hidden', excerpt: 'x', content: '<p>x</p>', createdBy: oid(), status: 'draft' } as any);
}

describe('GET /api/public/sitemap', () => {
  beforeEach(async () => {
    resetSiteDirectoryCache();
    await Promise.all([BlogPost.deleteMany({}), GlossaryTerm.deleteMany({}), BlogCategory.deleteMany({}), GlossaryCategory.deleteMany({})]);
    await seed();
  });

  it('TC-SDIR-101 @smoke is public and lists only live content, grouped by category, plus every free tool', async () => {
    const res = await api().get('/api/public/sitemap');
    expectStatus(res, 200);
    expect(res.headers['cache-control']).toContain('max-age=300');
    const d = res.body;
    expect(d.origin).toBe('https://cubigent.com');
    expect(d.totals.blogs).toBe(1); // live only: the draft and the scheduled-in-the-future post are left out
    expect(d.blogs.groups.flatMap((g: any) => g.items.map((i: any) => i[1]))).toEqual(['live-post']);
    expect(d.blogs.groups[0]).toMatchObject({ name: 'CRM Guides', hubPath: '/blog?category=crm-guides' });
    expect(d.glossary.groups.flatMap((g: any) => g.items.map((i: any) => i[1]))).toEqual(['lead']);
    expect(d.totals.tools).toBeGreaterThan(100);
    expect(d.tools.groups.some((g: any) => g.name === 'Finance' && g.items.some((i: any) => i[1] === 'gst-calculator'))).toBe(true);
    expect(d.pages.some((p: any) => p.path === '/products/crm')).toBe(true);
    expect(JSON.stringify(d)).not.toContain('draft-post');
  });

  it('TC-SDIR-102 answers 304 when the ETag still matches', async () => {
    const first = await api().get('/api/public/sitemap');
    const again = await api().get('/api/public/sitemap').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
  });

  it('TC-SDIR-103 a newly published post shows up once the short cache has been refreshed', async () => {
    await api().get('/api/public/sitemap');
    const author = (await BlogAuthor.findOne())!;
    await BlogPost.create({ title: 'Fresh', slug: 'fresh', excerpt: 'x', content: '<p>x</p>', author: author._id, createdBy: oid(), status: 'published', publishedAt: new Date('2026-11-01') });
    resetSiteDirectoryCache(); // production waits out SITE_DIRECTORY_TTL_SECONDS (default 5 minutes)
    const res = await api().get('/api/public/sitemap');
    expect(res.body.blogs.groups.flatMap((g: any) => g.items.map((i: any) => i[1]))).toContain('fresh');
  });
});
