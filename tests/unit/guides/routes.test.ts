/** Routes through the real app; only the database models and S3 are replaced, so these run without MongoDB. */
import jwt from 'jsonwebtoken';
import request from 'supertest';
import sharp from 'sharp';

const video = { create: jest.fn(), find: jest.fn(), findOne: jest.fn(), countDocuments: jest.fn(), aggregate: jest.fn(), distinct: jest.fn(), updateMany: jest.fn(), findByIdAndUpdate: jest.fn(), findByIdAndDelete: jest.fn() };
const category = { find: jest.fn(), findOne: jest.fn(), findById: jest.fn(), exists: jest.fn(), create: jest.fn(), updateOne: jest.fn(), deleteOne: jest.fn() };
const media = { create: jest.fn(), findOne: jest.fn(), findById: jest.fn(), deleteOne: jest.fn() };
const s3 = { putObject: jest.fn(), getObjectBytes: jest.fn(), s3Configured: jest.fn(() => true), deleteObject: jest.fn() };
jest.mock('../../../src/models/GuideVideo', () => ({ __esModule: true, default: video, GUIDE_LEVELS: ['Beginner', 'Intermediate', 'Advanced'] }));
jest.mock('../../../src/models/GuideCategory', () => ({ __esModule: true, default: category }));
jest.mock('../../../src/models/MediaAsset', () => ({ __esModule: true, default: media }));
jest.mock('../../../src/services/s3Service', () => ({ ...jest.requireActual('../../../src/services/s3Service'), ...s3 }));

process.env.JWT_SECRET = 'test-secret-test-secret-test-secret';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = require('../../../src/app').default;
const admin = `Bearer ${jwt.sign({ id: '507f1f77bcf86cd799439011', accountType: 'superadmin' }, process.env.JWT_SECRET)}`;
const ID = 'uZafAz6ysOI';

beforeEach(() => { jest.clearAllMocks(); media.findOne.mockReturnValue({ lean: async () => null }); video.create.mockImplementation(async (d: any) => ({ _id: 'v1', ...d })); });

describe('training videos API', () => {
  it('TC-GUIDE-010 @smoke only published videos are listed publicly', async () => {
    const chain: any = { select: () => chain, sort: () => chain, limit: () => chain, lean: async () => [{ title: 'A' }] };
    video.find.mockReturnValue(chain);
    const res = await request(app).get('/api/guides');
    expect(res.status).toBe(200);
    expect(res.body.videos).toEqual([{ title: 'A' }]);
    expect(video.find).toHaveBeenCalledWith({ published: true });
  });

  it('TC-GUIDE-011 @smoke writing needs an admin login', async () => {
    expect((await request(app).post('/api/guides/admin').send({ title: 'x', video: ID })).status).toBe(401);
    expect((await request(app).get('/api/guides/admin')).status).toBe(401);
  });

  it('TC-GUIDE-012 @regression stores only the video id from an embed code and keeps one featured', async () => {
    const res = await request(app).post('/api/guides/admin').set('Authorization', admin).send({
      title: 'Getting started', video: `<iframe src="https://www.youtube.com/embed/${ID}"></iframe>`, featured: true, published: true, duration: '7:24',
    });
    expect(res.status).toBe(201);
    expect(video.create).toHaveBeenCalledWith({ title: 'Getting started', youtubeId: ID, featured: true, published: true, duration: '7:24' });
    expect(video.updateMany).toHaveBeenCalled();
  });

  it.each([
    [{ video: ID }, 'title'],
    [{ title: 'x', video: 'https://vimeo.com/1' }, 'video'],
    [{ title: 'x', video: ID, duration: 'seven' }, 'duration'],
  ])('TC-GUIDE-013 @regression refuses bad input %j', async (body, field) => {
    const res = await request(app).post('/api/guides/admin').set('Authorization', admin).send(body);
    expect(res.status).toBe(400);
    expect(res.body.field).toBe(field);
    expect(video.create).not.toHaveBeenCalled();
  });
});

describe('cover images API', () => {
  const upload = (body: Buffer) => request(app).post('/api/media/admin/images?fileName=cover.png').set('Authorization', admin).set('Content-Type', 'image/png').send(body);

  it('TC-MEDIA-001 @smoke resizes, stores in S3 as WebP and returns a permanent link', async () => {
    const png = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#6d3df5' } }).png().toBuffer();
    media.create.mockImplementation(async (d: any) => ({ _id: '507f1f77bcf86cd799439012', ...d }));
    const res = await upload(png);
    expect(res.status).toBe(201);
    expect(res.body.image).toMatchObject({ fileName: 'cover.png', width: 1600, height: 800 });
    expect(res.body.image.url).toMatch(/\/api\/media\/files\/507f1f77bcf86cd799439012\.webp$/);
    expect(media.create).toHaveBeenCalledWith(expect.objectContaining({ contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) }));
    expect(s3.putObject).toHaveBeenCalledWith(expect.objectContaining({ contentType: 'image/webp', key: expect.stringMatching(/^keywordsfly\/platform\/media\//) }));
  });

  it('TC-MEDIA-005 @regression refuses a photo that is already in the library', async () => {
    const png = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#112233' } }).png().toBuffer();
    media.findOne.mockReturnValue({ lean: async () => ({ _id: '507f1f77bcf86cd799439013', fileName: 'first.png' }) });
    const res = await upload(png);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already in your image library as "first\.png"/);
    expect(res.body.image.url).toMatch(/507f1f77bcf86cd799439013\.webp$/);
    expect(s3.putObject).not.toHaveBeenCalled();
    expect(media.create).not.toHaveBeenCalled();
  });

  it('TC-MEDIA-002 @regression refuses a file that is not really an image', async () => {
    const res = await upload(Buffer.from('<svg onload=alert(1)>'));
    expect(res.status).toBe(400);
    expect(s3.putObject).not.toHaveBeenCalled();
  });

  it('TC-MEDIA-003 @regression upload needs a login', async () => {
    expect((await request(app).post('/api/media/admin/images').set('Content-Type', 'image/png').send(Buffer.from('x'))).status).toBe(401);
  });

  it('TC-MEDIA-004 @smoke serves the image to other sites with a long cache', async () => {
    media.findById.mockReturnValue({ select: () => ({ lean: async () => ({ key: 'k', mimeType: 'image/webp' }) }) });
    s3.getObjectBytes.mockResolvedValue(Buffer.from('bytes'));
    const res = await request(app).get('/api/media/files/507f1f77bcf86cd799439012.webp');
    expect(res.status).toBe(200);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(res.headers['cache-control']).toContain('immutable');
  });
});

describe('deleting a cover image', () => {
  const BlogPost = require('../../../src/models/BlogPost').default;
  const GlossaryTerm = require('../../../src/models/GlossaryTerm').default;
  const id = '507f1f77bcf86cd799439012';
  const remove = () => request(app).delete(`/api/media/admin/images/${id}`).set('Authorization', admin);
  beforeEach(() => {
    media.findById.mockReturnValue({ select: () => ({ lean: async () => ({ key: 'k.webp' }) }) });
    s3.deleteObject.mockClear(); media.deleteOne.mockClear();
    jest.spyOn(GlossaryTerm, 'exists').mockResolvedValue(null as never);
  });
  it('removes it from S3 when nothing uses it', async () => {
    jest.spyOn(BlogPost, 'exists').mockResolvedValue(null as never);
    expect((await remove()).status).toBe(200);
    expect(s3.deleteObject).toHaveBeenCalledWith('k.webp');
    expect(media.deleteOne).toHaveBeenCalledWith({ _id: id });
  });
  it('keeps it when a blog post shows it', async () => {
    jest.spyOn(BlogPost, 'exists').mockResolvedValue({ _id: 'p' } as never);
    expect((await remove()).status).toBe(409);
    expect(s3.deleteObject).not.toHaveBeenCalled();
  });
  it('needs a signed-in admin', async () => {
    expect((await request(app).delete(`/api/media/admin/images/${id}`)).status).toBe(401);
  });
});

describe('deleting many cover images at once', () => {
  const BlogPost = require('../../../src/models/BlogPost').default;
  const GlossaryTerm = require('../../../src/models/GlossaryTerm').default;
  const A = '507f1f77bcf86cd799439012';
  const B = '507f1f77bcf86cd799439013';
  const C = '507f1f77bcf86cd799439014';
  const bulk = (body: unknown) => request(app).post('/api/media/admin/images/bulk-delete').set('Authorization', admin).send(body as object);
  beforeEach(() => {
    s3.deleteObject.mockClear(); media.deleteOne.mockClear();
    media.findById.mockImplementation((id: string) => ({ select: () => ({ lean: async () => (id === C ? null : { key: `${id}.webp`, fileName: `${id}.png` }) }) }));
    jest.spyOn(GlossaryTerm, 'exists').mockResolvedValue(null as never);
  });

  it('TC-MEDIA-010 @smoke deletes the free ones, skips the one a post uses, reports the missing one', async () => {
    jest.spyOn(BlogPost, 'exists').mockImplementation((async (f: any) => (String(f.$or[0]['coverImage.url']).includes(B) ? { _id: 'p' } : null)) as never);
    const res = await bulk({ ids: [A, B, C, A] });
    expect(res.status).toBe(200);
    expect(res.body.deleted).toEqual([A]);
    expect(res.body.skipped).toEqual([
      { id: B, fileName: `${B}.png`, reason: 'used in a blog post' },
      { id: C, reason: 'not found' },
    ]);
    expect(s3.deleteObject).toHaveBeenCalledTimes(1);
    expect(s3.deleteObject).toHaveBeenCalledWith(`${A}.webp`);
  });

  it('TC-MEDIA-011 @regression needs a login and a real list of ids', async () => {
    expect((await request(app).post('/api/media/admin/images/bulk-delete').send({ ids: [A] })).status).toBe(401);
    for (const body of [{}, { ids: [] }, { ids: 'x' }, { ids: [1] }]) expect((await bulk(body)).status).toBe(400);
    expect((await bulk({ ids: Array.from({ length: 101 }, (_, i) => String(i)) })).status).toBe(400);
    expect(s3.deleteObject).not.toHaveBeenCalled();
  });
});

/** A mongoose-style query: every step returns itself and awaiting it gives `result`. */
const query = (result: unknown): any => { const q: any = { select: () => q, sort: () => q, skip: () => q, limit: () => q, lean: async () => result }; return q; };
const ID1 = '507f1f77bcf86cd799439021';

describe('guides: pages, topics and shared links', () => {
  it('TC-GUIDE-020 @smoke the public list is one page at a time, with the featured video apart and the topics that have videos', async () => {
    const featured = { _id: 'f1', title: 'Intro', youtubeId: 'aaaaaaaaaaa' };
    video.findOne.mockReturnValue(query(featured));
    video.find.mockReturnValue(query([{ title: 'B' }]));
    video.countDocuments.mockResolvedValue(19);
    video.aggregate.mockResolvedValue([{ _id: 'CRM', count: 4 }, { _id: 'Finance', count: 2 }]);
    const res = await request(app).get('/api/guides?page=2&limit=9');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ videos: [{ title: 'B' }], featured, total: 19, page: 2, limit: 9, pages: 3, categories: [{ name: 'CRM', count: 4 }, { name: 'Finance', count: 2 }] });
    expect(video.countDocuments.mock.calls[0][0]).toMatchObject({ published: true, _id: { $ne: 'f1' } });
  });

  it('TC-GUIDE-021 @regression searching or choosing a topic hides the featured card and filters on the server', async () => {
    video.find.mockReturnValue(query([]));
    video.countDocuments.mockResolvedValue(0);
    video.aggregate.mockResolvedValue([]);
    const res = await request(app).get('/api/guides?category=CRM&q=lead%20setup');
    expect(res.body.featured).toBeNull();
    expect(res.body.pages).toBe(1);
    expect(video.findOne).not.toHaveBeenCalled();
    const filter = video.countDocuments.mock.calls[0][0];
    expect(filter.published).toBe(true);
    expect(filter.category.test('crm')).toBe(true);
    expect(filter.category.test('crm extra')).toBe(false);
    expect(filter.$or).toHaveLength(3);
  });

  it('TC-GUIDE-022 @regression odd page sizes and special characters in the search are handled safely', async () => {
    video.find.mockReturnValue(query([]));
    video.countDocuments.mockResolvedValue(0);
    video.aggregate.mockResolvedValue([]);
    const res = await request(app).get('/api/guides?page=-5&limit=9999&q=(a%2B)*');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ page: 1, limit: 50 });
    expect(() => video.countDocuments.mock.calls[0][0].$or[0].title.test('(a+)*')).not.toThrow();
    expect(video.countDocuments.mock.calls[0][0].$or[0].title.test('(a+)*')).toBe(true);
  });

  it('TC-GUIDE-023 @smoke a shared video link finds its video on any page; unknown or odd ids are 404', async () => {
    video.findOne.mockReturnValue(query({ title: 'Deep one', youtubeId: 'uZafAz6ysOI' }));
    const ok = await request(app).get('/api/guides/video/uZafAz6ysOI');
    expect(ok.status).toBe(200);
    expect(ok.body.video.title).toBe('Deep one');
    expect(video.findOne).toHaveBeenCalledWith({ published: true, youtubeId: 'uZafAz6ysOI' });
    video.findOne.mockClear();
    expect((await request(app).get('/api/guides/video/short')).status).toBe(404);
    expect(video.findOne).not.toHaveBeenCalled();
  });

  it('TC-GUIDE-024 @smoke the admin list can be paged; without paging it still returns everything', async () => {
    video.find.mockReturnValue(query([{ title: 'A' }]));
    video.countDocuments.mockResolvedValue(25);
    const paged = await request(app).get('/api/guides/admin?page=3').set('Authorization', admin);
    expect(paged.body).toMatchObject({ total: 25, page: 3, limit: 10, pages: 3 });
    const all = await request(app).get('/api/guides/admin').set('Authorization', admin);
    expect(all.body).toEqual({ videos: [{ title: 'A' }] });
  });
});

describe('guides: one plain list', () => {
  it('TC-GUIDE-025 @regression ?featured=0 keeps the featured video inside the list instead of splitting it out', async () => {
    video.find.mockReturnValue(query([{ title: 'Intro', featured: true }, { title: 'B' }]));
    video.countDocuments.mockResolvedValue(2);
    video.aggregate.mockResolvedValue([]);
    const res = await request(app).get('/api/guides?page=1&limit=16&featured=0');
    expect(res.body.featured).toBeNull();
    expect(res.body.total).toBe(2);
    expect(video.findOne).not.toHaveBeenCalled();
    expect(video.countDocuments.mock.calls[0][0]).toEqual({ published: true });
  });
});

describe('guide categories', () => {
  const auth = (r: request.Test) => r.set('Authorization', admin);

  it('TC-GUIDE-030 @smoke lists categories with counts, adding the ones older videos already use', async () => {
    video.distinct.mockResolvedValue(['CRM', ' ', 'Finance']);
    category.updateOne.mockResolvedValue({});
    category.find.mockReturnValue({ sort: () => ({ lean: async () => [{ _id: 'c1', name: 'CRM', nameKey: 'crm' }, { _id: 'c2', name: 'Finance', nameKey: 'finance' }] }) });
    video.aggregate.mockResolvedValue([{ _id: 'crm', count: 3 }]);
    const res = await auth(request(app).get('/api/guides/admin/categories'));
    expect(res.body.categories).toEqual([{ _id: 'c1', name: 'CRM', count: 3 }, { _id: 'c2', name: 'Finance', count: 0 }]);
    expect(category.updateOne).toHaveBeenCalledTimes(2);
  });

  it('TC-GUIDE-031 @smoke creates a category, trims it, and refuses a duplicate in any letter case', async () => {
    category.findOne.mockReturnValue({ lean: async () => null });
    category.create.mockImplementation(async (d: any) => ({ _id: 'c9', ...d }));
    const ok = await auth(request(app).post('/api/guides/admin/categories')).send({ name: '  Sales   Tips ' });
    expect(ok.status).toBe(201);
    expect(ok.body.category).toEqual({ _id: 'c9', name: 'Sales Tips', count: 0 });
    expect(category.create).toHaveBeenCalledWith({ name: 'Sales Tips', nameKey: 'sales tips' });

    category.findOne.mockReturnValue({ lean: async () => ({ _id: 'c1', name: 'CRM' }) });
    const dup = await auth(request(app).post('/api/guides/admin/categories')).send({ name: 'crm' });
    expect(dup.status).toBe(409);
    expect(dup.body.category).toEqual({ _id: 'c1', name: 'CRM' });
  });

  it.each([[{}], [{ name: 'x' }], [{ name: 'a'.repeat(41) }], [{ name: '<b>hi</b>' }], [{ name: 5 }]])('TC-GUIDE-032 @regression refuses the bad name %j', async (body) => {
    const res = await auth(request(app).post('/api/guides/admin/categories')).send(body);
    expect(res.status).toBe(400);
    expect(category.create).not.toHaveBeenCalled();
  });

  it('TC-GUIDE-033 @regression category writes need the right admin permission', async () => {
    expect((await request(app).post('/api/guides/admin/categories').send({ name: 'Zed' })).status).toBe(401);
    expect((await request(app).get('/api/guides/admin/categories')).status).toBe(401);
    expect((await request(app).delete(`/api/guides/admin/categories/${ID1}`)).status).toBe(401);
  });

  it('TC-GUIDE-034 @smoke renaming moves the videos to the new name', async () => {
    const doc: any = { _id: ID1, name: 'CRM', nameKey: 'crm', save: jest.fn(async () => undefined) };
    category.findById.mockResolvedValue(doc);
    category.exists.mockResolvedValue(null);
    video.updateMany.mockResolvedValue({ modifiedCount: 4 });
    const res = await auth(request(app).put(`/api/guides/admin/categories/${ID1}`)).send({ name: 'Customer CRM' });
    expect(res.status).toBe(200);
    expect(res.body.videosUpdated).toBe(4);
    expect(doc.save).toHaveBeenCalled();
    expect(video.updateMany.mock.calls[0][1]).toEqual({ $set: { category: 'Customer CRM' } });
  });

  it('TC-GUIDE-035 @regression a category still used by videos cannot be deleted; an empty one can', async () => {
    category.findById.mockResolvedValue({ _id: ID1, name: 'CRM' });
    video.countDocuments.mockResolvedValue(2);
    const blocked = await auth(request(app).delete(`/api/guides/admin/categories/${ID1}`));
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toContain('2 videos');
    expect(category.deleteOne).not.toHaveBeenCalled();

    video.countDocuments.mockResolvedValue(0);
    category.deleteOne.mockResolvedValue({});
    expect((await auth(request(app).delete(`/api/guides/admin/categories/${ID1}`))).status).toBe(200);
    expect(category.deleteOne).toHaveBeenCalled();
  });

  it('TC-GUIDE-036 @regression saving a video under a new category name creates the category', async () => {
    video.create.mockImplementation(async (d: any) => ({ _id: 'v7', ...d }));
    category.updateOne.mockResolvedValue({});
    await auth(request(app).post('/api/guides/admin')).send({ title: 'T', video: 'uZafAz6ysOI', category: 'Brand New' });
    expect(category.updateOne).toHaveBeenCalledWith({ nameKey: 'brand new' }, { $setOnInsert: { name: 'Brand New', nameKey: 'brand new' } }, { upsert: true });
  });
});
