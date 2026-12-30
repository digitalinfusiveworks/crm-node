/**
 * Blog & glossary taxonomy admin (super admin): categories with post counts,
 * duplicate names / slugs, rename and delete; blog authors with avatar URLs,
 * duplicates and public avatar resolution.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createSuperAdmin } from '../helpers/factories';

describe.each([['blog'], ['glossary']])('%s categories (/api/%s/admin/categories)', (area) => {
  it(`TC-${area === 'blog' ? 'BLOGCAT' : 'GLOSCAT'}-001 @regression create, list, rename, duplicate checks and delete`, async () => {
    const sa = await createSuperAdmin();
    const t = as(sa.token);
    const base = `/api/${area}/admin/categories`;
    const c = await t.post(base).send({ name: 'Sales Tips' });
    expectStatus(c, 201);
    expect(c.body.category.slug).toBe('sales-tips');
    expect((await t.post(base).send({ name: '' })).status).toBe(400);
    expect((await t.post(base).send({ name: '!!!' })).status).toBe(400);
    expect((await t.post(base).send({ name: 'Sales Tips' })).status).toBe(409);
    const other = await t.post(base).send({ name: 'Marketing' });
    const list = await t.get(base);
    expectStatus(list, 200);
    expect(list.body.categories.map((x: any) => x.name)).toEqual(['Marketing', 'Sales Tips']);
    expect(list.body.categories[0]).toHaveProperty(area === 'blog' ? 'postCount' : '_id');
    const id = c.body.category._id;
    const ren = await t.put(`${base}/${id}`).send({ name: 'Selling Tips' });
    expectStatus(ren, 200);
    expect(ren.body.category.slug).toBe('selling-tips');
    expect((await t.put(`${base}/${id}`).send({ name: 'Marketing' })).status).toBe(409);
    expect((await t.put(`${base}/${id}`).send({ name: '' })).status).toBe(400);
    expect((await t.put(`${base}/nope`).send({ name: 'x' })).status).toBe(400);
    expect((await t.put(`${base}/65f0a0a0a0a0a0a0a0a0a0a0`).send({ name: 'Brand new' })).status).toBe(404);
    expectStatus(await t.delete(`${base}/${other.body.category._id}`), 200);
    expect((await t.delete(`${base}/65f0a0a0a0a0a0a0a0a0a0a0`)).status).toBe(404);
    expectStatus(await api().get(`/api/${area}/categories`), 200);
  });
});

describe('Blog authors (/api/blog/admin/authors)', () => {
  it('TC-BLOGAUTH-001 @regression create with an avatar URL, list, update, duplicates and delete', async () => {
    const sa = await createSuperAdmin();
    const t = as(sa.token);
    const a = await t.post('/api/blog/admin/authors').send({ name: 'Asha Rao', position: 'Head of Growth', avatarUrl: 'https://cdn.test/asha.png' });
    expectStatus(a, 201);
    expect(a.body.author.avatarUrl).toBe('https://cdn.test/asha.png');
    expect((await t.post('/api/blog/admin/authors').send({ name: 'Asha Rao', position: 'x' })).status).toBe(409);
    expect((await t.post('/api/blog/admin/authors').send({ name: 'Bad Avatar', position: 'x', avatarKey: 'not/our/key.png' })).status).toBe(400);
    expect((await t.post('/api/blog/admin/authors').send({ name: '', position: 'x' })).status).toBe(400);
    const b = await t.post('/api/blog/admin/authors').send({ name: 'Bala', position: 'Writer' });
    const list = await t.get('/api/blog/admin/authors');
    expectStatus(list, 200);
    expect(list.body.authors.length).toBe(2);
    const id = a.body.author._id;
    const upd = await t.put(`/api/blog/admin/authors/${id}`).send({ name: 'Asha R.', position: 'VP Growth', avatarUrl: '' });
    expectStatus(upd, 200);
    expect((await t.put(`/api/blog/admin/authors/${id}`).send({ name: 'Bala', position: 'x' })).status).toBe(409);
    expect((await t.put(`/api/blog/admin/authors/${id}`).send({ avatarKey: 'not/our/key.png' })).status).toBe(400);
    expect((await t.put('/api/blog/admin/authors/65f0a0a0a0a0a0a0a0a0a0a0').send({ name: 'Z', position: 'Z' })).status).toBe(404);
    const up = await t.post('/api/blog/admin/authors/avatar-upload-url').send({ fileName: 'me.png', mimeType: 'image/png', sizeBytes: 1000 });
    expect(up.status).toBeLessThan(500);
    expectStatus(await t.delete(`/api/blog/admin/authors/${b.body.author._id}`), 200);
    expect((await t.delete('/api/blog/admin/authors/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
  });
});
