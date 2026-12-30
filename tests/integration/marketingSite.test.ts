/**
 * Public marketing-site backends (super admin managed): Blog (posts,
 * categories, authors, revisions), Glossary, Internal Link Assistant,
 * Contact Inquiries, Demo Requests and Sitemaps.
 */
import { api, as } from '../helpers/api';
import { createOwner, createSuperAdmin } from '../helpers/factories';
import { freezeTime, unfreezeTime } from '../helpers/clock';

afterEach(() => unfreezeTime());

async function blogSetup() {
  const sa = await createSuperAdmin();
  const cat = (await as(sa.token).post('/api/blog/admin/categories').send({ name: 'CRM Tips' })).body.category;
  const author = (await as(sa.token).post('/api/blog/admin/authors').send({ name: 'Anita Desai', position: 'Head of Content' })).body.author;
  return { sa, cat, author };
}

describe('Blog (/api/blog)', () => {
  it('TC-BLOG-001 @smoke super admin drafts a post → publishes → it appears publicly by slug', async () => {
    const { sa, cat, author } = await blogSetup();
    expect(cat).toMatchObject({ name: 'CRM Tips', slug: 'crm-tips' });
    const created = await as(sa.token).post('/api/blog/admin').send({
      title: 'How to Qualify Leads Fast', author: author._id, category: cat._id, content: '<p>' + 'word '.repeat(450) + '</p>', tags: ['sales'],
    });
    expect(created.status).toBe(201);
    const post = created.body.post;
    expect(post).toMatchObject({ slug: 'how-to-qualify-leads-fast', status: 'draft', wordCount: 450, readingTime: expect.any(Number) });
    expect(post.excerpt).not.toContain('<p>');

    expect((await api().get(`/api/blog/${post.slug}`)).status).toBe(404); // drafts are private
    await as(sa.token).patch(`/api/blog/admin/${post._id}/status`).send({ status: 'published' }).expect(200);
    const pub = await api().get(`/api/blog/${post.slug}`);
    expect(pub.status).toBe(200);
    expect(pub.body.post).toMatchObject({ title: 'How to Qualify Leads Fast', category: { slug: 'crm-tips' }, author: { name: 'Anita Desai' } });
    expect((await api().get('/api/blog?category=crm-tips')).body.total).toBe(1);
    expect((await api().get('/api/blog/categories')).status).toBe(200);
  });

  it('TC-BLOG-002 slugs are de-duplicated; updates create revisions', async () => {
    const { sa, author } = await blogSetup();
    const a = (await as(sa.token).post('/api/blog/admin').send({ title: 'Same Title', author: author._id })).body.post;
    const b = (await as(sa.token).post('/api/blog/admin').send({ title: 'Same Title', author: author._id })).body.post;
    expect(a.slug).not.toBe(b.slug);
    await as(sa.token).put(`/api/blog/admin/${a._id}`).send({ title: 'Changed' }).expect(200);
    const revs = await as(sa.token).get(`/api/blog/admin/${a._id}/revisions`);
    expect(revs.status).toBe(200);
    expect(JSON.stringify(revs.body).length).toBeGreaterThan(10);
  });

  it('TC-BLOG-003 validation: title, author, category ids, status', async () => {
    const { sa, author } = await blogSetup();
    expect((await as(sa.token).post('/api/blog/admin').send({ author: author._id })).status).toBe(400);
    expect((await as(sa.token).post('/api/blog/admin').send({ title: 'x' })).status).toBe(400);
    expect((await as(sa.token).post('/api/blog/admin').send({ title: 'x', author: author._id, category: 'nope' })).status).toBe(400);
    const p = (await as(sa.token).post('/api/blog/admin').send({ title: 'x', author: author._id })).body.post;
    expect((await as(sa.token).patch(`/api/blog/admin/${p._id}/status`).send({ status: 'live' })).status).toBe(400);
    expect((await as(sa.token).get('/api/blog/admin/not-an-id')).status).toBe(400);
  });

  it('TC-BLOG-004 categories/authors in use cannot be deleted; duplicates rejected', async () => {
    const { sa, cat, author } = await blogSetup();
    expect((await as(sa.token).post('/api/blog/admin/categories').send({ name: 'crm tips' })).status).toBe(409);
    expect((await as(sa.token).post('/api/blog/admin/authors').send({ name: 'Anita Desai', position: 'x' })).status).toBe(409);
    expect((await as(sa.token).post('/api/blog/admin/authors').send({ name: 'No Position' })).status).toBe(400);
    const p = (await as(sa.token).post('/api/blog/admin').send({ title: 'x', author: author._id, category: cat._id })).body.post;
    expect((await as(sa.token).delete(`/api/blog/admin/categories/${cat._id}`)).status).toBe(409);
    expect((await as(sa.token).delete(`/api/blog/admin/authors/${author._id}`)).status).toBe(409);
    await as(sa.token).delete(`/api/blog/admin/${p._id}`).expect(200);
    expect((await as(sa.token).delete(`/api/blog/admin/categories/${cat._id}`)).status).toBe(200);
  });

  it('TC-BLOG-005 admin endpoints are super-admin only; public list hides drafts', async () => {
    const { sa, author } = await blogSetup();
    const owner = await createOwner();
    await as(sa.token).post('/api/blog/admin').send({ title: 'Secret draft', author: author._id });
    expect((await as(owner.token).get('/api/blog/admin')).status).toBe(403);
    expect((await api().post('/api/blog/admin').send({ title: 'x' })).status).toBe(401);
    expect((await api().get('/api/blog')).body.total).toBe(0);
    expect((await as(sa.token).get('/api/blog/admin?status=draft')).body.total).toBe(1);
  });
});

describe('Glossary (/api/glossary)', () => {
  it('TC-GLOS-001 @smoke create term → publish → public list & detail', async () => {
    const sa = await createSuperAdmin();
    const cat = (await as(sa.token).post('/api/glossary/admin/categories').send({ name: 'Sales' })).body.category;
    const term = (await as(sa.token).post('/api/glossary/admin').send({ title: 'Lead Scoring', category: cat._id, content: '<p>Ranking leads</p>' })).body.term;
    expect(term).toMatchObject({ slug: 'lead-scoring', status: 'draft' });
    expect((await api().get('/api/glossary/lead-scoring')).status).toBe(404);
    await as(sa.token).patch(`/api/glossary/admin/${term._id}/status`).send({ status: 'published' }).expect(200);
    expect((await api().get('/api/glossary/lead-scoring')).status).toBe(200);
    expect((await api().get('/api/glossary')).body.total).toBe(1);
    expect((await api().get('/api/glossary/categories')).status).toBe(200);
  });

  it('TC-GLOS-002 validation and access control', async () => {
    const sa = await createSuperAdmin();
    expect((await as(sa.token).post('/api/glossary/admin').send({})).status).toBe(400);
    expect((await as(sa.token).post('/api/glossary/admin').send({ title: 'X', category: 'bad' })).status).toBe(400);
    expect((await as((await createOwner()).token).get('/api/glossary/admin')).status).toBe(403);
  });
});

describe('Internal link assistant (/api/internal-links)', () => {
  it('TC-ILINK-001 creates rules for on-site targets only; detects anchor conflicts', async () => {
    const sa = await createSuperAdmin();
    const ok = await as(sa.token).post('/api/internal-links/rules').send({ anchorText: 'lead scoring', targetUrl: 'https://cubigent.com/glossary/lead-scoring/' });
    expect(ok.status).toBe(201);
    expect(JSON.stringify(ok.body)).toContain('/glossary/lead-scoring');
    expect((await as(sa.token).post('/api/internal-links/rules').send({ anchorText: 'x', targetUrl: 'https://evil.example/x' })).status).toBe(400);
    expect((await as(sa.token).post('/api/internal-links/rules').send({ anchorText: 'x' })).status).toBe(400);
    expect((await as(sa.token).post('/api/internal-links/rules').send({ anchorText: 'lead scoring', targetUrl: '/pricing' })).status).toBe(409);
    expect((await as(sa.token).get('/api/internal-links/rules')).status).toBe(200);
  });

  it('TC-ILINK-002 status changes and archive; super admin only', async () => {
    const sa = await createSuperAdmin();
    const rule = (await as(sa.token).post('/api/internal-links/rules').send({ anchorText: 'crm', targetUrl: '/crm' })).body;
    const id = rule.rule?._id ?? rule._id;
    expect((await as(sa.token).patch(`/api/internal-links/rules/${id}/status`).send({ status: 'nope' })).status).toBe(400);
    expect((await as(sa.token).delete(`/api/internal-links/rules/${id}`)).status).toBe(200);
    expect((await as((await createOwner()).token).get('/api/internal-links/rules')).status).toBe(403);
  });
});

const leadForm = (o: Record<string, any> = {}) => ({
  fullName: 'Meera Iyer', workEmail: 'meera@startup.test', phone: '9876543210', companyName: 'Startup',
  jobRole: 'founder', companySize: '11-50', ...o,
});

describe('Contact inquiries (/api/contact-inquiries)', () => {
  it('TC-CONTACT-001 @smoke anyone can submit; super admin lists, reads (unread count) and deletes', async () => {
    const sa = await createSuperAdmin();
    const res = await api().post('/api/contact-inquiries').send(leadForm({ requirements: ['crm', 'ai'], message: 'Hi' }));
    expect(res.status).toBe(201);
    expect((await as(sa.token).get('/api/contact-inquiries/admin/unread-count')).status).toBe(200);
    const list = await as(sa.token).get('/api/contact-inquiries/admin?jobRole=founder');
    expect(list.status).toBe(200);
    const id = (list.body.inquiries ?? list.body.items ?? [])[0]?._id ?? res.body.id ?? res.body.inquiry?._id;
    expect((await as(sa.token).get(`/api/contact-inquiries/admin/${id}`)).status).toBe(200);
    expect((await as(sa.token).delete(`/api/contact-inquiries/admin/${id}`)).status).toBe(200);
    expect((await as(sa.token).get(`/api/contact-inquiries/admin/${id}`)).status).toBe(404);
  });

  it.each([
    [{ fullName: undefined }, 'fullName, workEmail, phone, companyName, jobRole and companySize are required'],
    [{ jobRole: 'astronaut' }, 'jobRole must be one of: founder, ceo, sales, marketing, operations, hr, it, other'],
    [{ companySize: '9000' }, 'companySize must be one of: 1-10, 11-50, 51-200, 201-500, 500+'],
    [{ requirements: ['crm', 'teleport'] }, 'requirements must be from: crm, sales, marketing, support, team, ai, analytics, complete'],
  ])('TC-CONTACT-002 validation %j', async (o, message) => {
    const res = await api().post('/api/contact-inquiries').send(leadForm(o));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-CONTACT-003 admin endpoints are super-admin only', async () => {
    expect((await as((await createOwner()).token).get('/api/contact-inquiries/admin')).status).toBe(403);
    expect((await api().get('/api/contact-inquiries/admin')).status).toBe(401);
  });
});

const womenForm = (o: Record<string, unknown> = {}) => ({
  fullName: 'Asha Rao', email: 'asha@shop.in', phone: '+91 98765 43210', city: 'Noida, India',
  businessName: 'Asha Crafts', industry: 'Retail / E-commerce', role: 'Founder', startDate: '2026-03-15',
  website: 'https://asha.shop', teamSize: '2–5', description: 'Handmade goods', challenge: 'Managing leads',
  social: '', consent: true, ...o,
});

describe('Women program applications (/api/women-applications)', () => {
  it('TC-WOMEN-001 @smoke anyone can apply; admin lists (paginated + filtered), reads and deletes', async () => {
    const sa = await createSuperAdmin();
    for (let i = 0; i < 3; i++) {
      const r = await api().post('/api/women-applications').send(womenForm({ email: `a${i}@shop.in`, fullName: `Applicant ${i}` }));
      expect(r.status).toBe(201);
    }
    expect((await api().post('/api/women-applications').send(womenForm({ email: 'b@shop.in', industry: 'Education', teamSize: 'Just me' }))).status).toBe(201);

    const page1 = await as(sa.token).get('/api/women-applications/admin?limit=3&page=1');
    expect(page1.body.applications).toHaveLength(3);
    expect(page1.body.pagination).toMatchObject({ total: 4, page: 1, limit: 3, pages: 2 });
    expect((await as(sa.token).get('/api/women-applications/admin?limit=3&page=2')).body.applications).toHaveLength(1);

    const edu = await as(sa.token).get('/api/women-applications/admin?industry=Education');
    expect(edu.body.applications).toHaveLength(1);
    expect((await as(sa.token).get('/api/women-applications/admin?search=applicant%202')).body.applications).toHaveLength(1);
    expect((await as(sa.token).get('/api/women-applications/admin?search=.*')).body.applications).toHaveLength(0); // regex chars are literal
    expect((await as(sa.token).get('/api/women-applications/admin?from=2999-01-01')).body.applications).toHaveLength(0);

    expect((await as(sa.token).get('/api/women-applications/admin/unread-count')).body.count).toBe(4);
    const id = edu.body.applications[0]._id;
    expect((await as(sa.token).get(`/api/women-applications/admin/${id}`)).body.application.isRead).toBe(true);
    expect((await as(sa.token).get('/api/women-applications/admin/unread-count')).body.count).toBe(3);
    expect((await as(sa.token).get('/api/women-applications/admin?isRead=false')).body.applications).toHaveLength(3);
    expect((await as(sa.token).delete(`/api/women-applications/admin/${id}`)).status).toBe(200);
    expect((await as(sa.token).get(`/api/women-applications/admin/${id}`)).status).toBe(404);
  });

  it.each([
    [{ fullName: '' }, 'Missing required fields: fullName'],
    [{ consent: false }, 'Please confirm the consent statement to apply'],
    [{ email: 'nope' }, 'Please enter a valid email address'],
    [{ industry: 'Mining' }, 'industry must be one of: Technology / SaaS, Retail / E-commerce, Education, Health / Wellness, Professional Services, Food / Hospitality, Manufacturing, Creative / Media, Other'],
    [{ startDate: '2025-12-31' }, 'This program is for businesses started in 2026'],
    [{ startDate: '2026-02-30' }, 'startDate must be a valid date (YYYY-MM-DD)'],
    [{ website: 'javascript:alert(1)' }, 'Website and profile links must start with http:// or https://'],
  ])('TC-WOMEN-002 validation %j', async (o, message) => {
    const res = await api().post('/api/women-applications').send(womenForm(o));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-WOMEN-003 the same email cannot apply twice', async () => {
    expect((await api().post('/api/women-applications').send(womenForm())).status).toBe(201);
    expect((await api().post('/api/women-applications').send(womenForm({ email: 'ASHA@shop.in' }))).status).toBe(409);
  });

  it('TC-WOMEN-004 admin endpoints are admin only', async () => {
    expect((await as((await createOwner()).token).get('/api/women-applications/admin')).status).toBe(403);
    expect((await api().get('/api/women-applications/admin')).status).toBe(401);
  });
});

describe('Demo requests (/api/demo-requests)', () => {
  // Server-local dates; TZ is pinned to UTC for the test run. Wed 10 Jun 2026.
  beforeEach(() => freezeTime('2026-06-10T03:00:00.000Z'));

  it('TC-DEMO-001 @smoke lists 45-min slots 10:00–17:30 and books one (slot then unavailable)', async () => {
    const slots = await api().get('/api/demo-requests/slots?date=2026-06-11');
    expect(slots.status).toBe(200);
    expect(slots.body.closed).toBe(false);
    expect(slots.body.slots).toHaveLength(10);
    expect(slots.body.slots[0]).toMatchObject({ slotKey: '10:00-10:45', label: '10:00 AM – 10:45 AM', available: true });

    const book = await api().post('/api/demo-requests').send(leadForm({ date: '2026-06-11', slotKey: '10:00-10:45', interests: ['crm'] }));
    expect(book.status).toBe(201);
    expect(book.body).toMatchObject({ message: 'Demo booked', slotLabel: '10:00 AM – 10:45 AM' });
    const after = await api().get('/api/demo-requests/slots?date=2026-06-11');
    expect(after.body.slots[0].available).toBe(false);
    expect((await api().post('/api/demo-requests').send(leadForm({ date: '2026-06-11', slotKey: '10:00-10:45' }))).status).toBe(409);
  });

  it('TC-DEMO-002 Sundays are closed; past and >3-month dates are out of range', async () => {
    expect((await api().get('/api/demo-requests/slots?date=2026-06-14')).body).toMatchObject({ closed: true, reason: 'closed' });
    expect((await api().get('/api/demo-requests/slots?date=2026-06-01')).body).toMatchObject({ closed: true, reason: 'past' });
    expect((await api().get('/api/demo-requests/slots?date=2026-12-01')).body).toMatchObject({ closed: true, reason: 'out-of-range' });
    expect((await api().get('/api/demo-requests/slots?date=2026-02-30')).status).toBe(400);
  });

  it('TC-DEMO-003 booking validation', async () => {
    expect((await api().post('/api/demo-requests').send(leadForm({ date: '2026-06-11', slotKey: '09:00-09:45' }))).body.message).toBe('That date/time is not a valid demo slot');
    expect((await api().post('/api/demo-requests').send(leadForm({ date: '11/06/2026', slotKey: '10:00-10:45' }))).body.message).toBe('date must be in YYYY-MM-DD format');
    expect((await api().post('/api/demo-requests').send(leadForm({ date: '2026-06-11', slotKey: '10:00-10:45', interests: ['x'] }))).status).toBe(400);
  });

  it('TC-DEMO-004 admin views are super-admin only', async () => {
    const sa = await createSuperAdmin();
    await api().post('/api/demo-requests').send(leadForm({ date: '2026-06-11', slotKey: '10:45-11:30' })).expect(201);
    expect((await as(sa.token).get('/api/demo-requests/admin')).status).toBe(200);
    expect((await as(sa.token).get('/api/demo-requests/admin/unread-count')).status).toBe(200);
    expect((await as((await createOwner()).token).get('/api/demo-requests/admin')).status).toBe(403);
  });
});

describe('Sitemaps', () => {
  it.each(['/sitemap.xml', '/sitemap-pages-products.xml', '/sitemap-tools-finance.xml'])('TC-SEO-001 %s is served as XML', async (path) => {
    const res = await api().get(path).buffer(true).parse((r, cb) => { let d = ''; r.setEncoding('utf8'); r.on('data', (c: string) => (d += c)); r.on('end', () => cb(null, d)); });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/xml/);
    expect(String(res.body)).toContain('<?xml');
  });

  it('TC-SEO-002 the old hard-coded sitemap files now redirect to the new index (full coverage: tests/integration/seoVisibility.test.ts)', async () => {
    const res = await api().get('/blog-post-sitemap.xml');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/sitemap.xml');
  });
});
