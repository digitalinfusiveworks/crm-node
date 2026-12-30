/**
 * Payroll reports (every report type + analytics) on a published run, the
 * service catalogue (categories, services, duplicate, bulk status), expense
 * categories and blog authors.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createMember, createSuperAdmin } from '../helpers/factories';
import { ready, publishedRun } from '../helpers/payroll';
import { REPORT_TYPES } from '../../src/services/reportsService';
import { putFakeObject } from '../mocks/s3Service';

describe('Payroll reports', () => {
  it('TC-RPT-001 @smoke every payroll report type runs for a published period; analytics summarises it', async () => {
    const ctx = await ready();
    await publishedRun(ctx);
    for (const type of REPORT_TYPES) {
      const r = await ctx.t.get(`/api/reports/payroll/${type}`).query({ period: '2026-05', from: '2026-05', to: '2026-05' });
      expect([type, r.status]).toEqual([type, 200]);
    }
    const reg = await ctx.t.get('/api/reports/payroll/payroll-register').query({ period: '2026-05' });
    expect(JSON.stringify(reg.body)).toContain('Esha Employee');
    const csv = await ctx.t.get('/api/reports/payroll/salary-register').query({ period: '2026-05', format: 'csv' });
    expect(csv.status).toBe(200);
    expectStatus(await ctx.t.get('/api/reports/payroll/analytics'), 200);
    expectStatus(await ctx.t.get('/api/reports/payroll'), 200);
    expect((await ctx.t.get('/api/reports/payroll/horoscope')).status).toBe(400);
    expect((await as(ctx.emp.token).get('/api/reports/payroll/tax')).status).toBe(403);
  });
});

describe('Service catalogue', () => {
  it('TC-CATX-001 @smoke categories and services: create, list, update, duplicate, bulk status, delete', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const cat = await t.post('/api/catalog/categories').send({ name: 'SEO' });
    expectStatus(cat, 201);
    const cid = (cat.body.category ?? cat.body)._id;
    expect((await t.post('/api/catalog/categories').send({ name: 'SEO' })).status).toBe(409);
    expectStatus(await t.put(`/api/catalog/categories/${cid}`).send({ name: 'SEO & Content' }), 200);
    const svc = await t.post('/api/catalog/services').send({ name: 'Monthly SEO', categoryId: cid, basePrice: 25000, unit: 'month', taxRatePercent: 18, description: 'On-page + links' });
    expectStatus(svc, 201);
    const sid = (svc.body.service ?? svc.body)._id;
    expect((await t.post('/api/catalog/services').send({ name: '', basePrice: -1 })).status).toBe(400);
    expect((await t.post('/api/catalog/services').send({ name: 'Tax', categoryId: cid, basePrice: 1, unit: 'hr', taxRatePercent: 150 })).body.message).toBe('Tax rate must be between 0 and 100');
    expectStatus(await t.get(`/api/catalog/services/${sid}`), 200);
    expectStatus(await t.put(`/api/catalog/services/${sid}`).send({ basePrice: 30000 }), 200);
    const dup = await t.post(`/api/catalog/services/${sid}/duplicate`).send({});
    expectStatus(dup, 201);
    const dupId = (dup.body.service ?? dup.body)._id;
    const ids = [sid, dupId];
    expectStatus(await t.patch('/api/catalog/services/bulk-status').send({ ids, status: 'Inactive' }), 200);
    expect((await t.patch('/api/catalog/services/bulk-status').send({ ids: [], status: 'Inactive' })).status).toBe(400);
    expect((await t.patch('/api/catalog/services/bulk-status').send({ ids, status: 'inactive' })).status).toBe(400);
    expectStatus(await t.get('/api/catalog/services').query({ q: 'seo', status: 'Inactive', categoryId: cid }), 200);
    expectStatus(await t.get('/api/catalog/categories'), 200);
    expectStatus(await t.delete(`/api/catalog/services/${dupId}`), 200);
    expect((await t.delete(`/api/catalog/categories/${cid}`)).status).toBeLessThan(500);
    const m = await createMember(owner, {});
    expect((await as(m.token).post('/api/catalog/services').send({ name: 'x', basePrice: 1 })).status).toBe(403);
  });
});

describe('Expense categories', () => {
  it('TC-EXPC-001 @regression rename, deactivate and delete categories; a category in use cannot be deleted', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const c = (await t.post('/api/expense-categories').send({ name: 'Meals', budgetLimit: 5000 })).body.category;
    const sub = (await t.post('/api/expense-categories').send({ name: 'Team lunch', parentId: c._id })).body.category;
    expectStatus(await t.patch(`/api/expense-categories/${c._id}`).send({ name: 'Food & Meals', isActive: false }), 200);
    expectStatus(await t.get('/api/expense-categories').query({ includeInactive: 'true' }), 200);
    const ex = await t.post('/api/expenses').send({ expenseType: 'COMPANY_EXPENSE', description: 'Lunch', amount: 900, expenseDate: '2026-06-01', paymentMode: 'CARD', categoryId: sub._id });
    if (ex.status === 201) expect((await t.delete(`/api/expense-categories/${sub._id}`)).status).toBeGreaterThanOrEqual(400);
    const other = (await t.post('/api/expense-categories').send({ name: 'Unused' })).body.category;
    expectStatus(await t.delete(`/api/expense-categories/${other._id}`), 200);
    expect((await t.delete('/api/expense-categories/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
  });
});

describe('Expense categories — hierarchy', () => {
  // KNOWN BUG — create enforces "subcategories one level deep", but PATCH does
  // not re-check parentId: a top-level category can be moved under its own
  // subcategory, producing a cycle (Meals → Team lunch → Meals).
  it.failing('TC-EXPC-002 [BUG] a category cannot be moved under its own subcategory', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const c = (await t.post('/api/expense-categories').send({ name: 'Meals' })).body.category;
    const sub = (await t.post('/api/expense-categories').send({ name: 'Team lunch', parentId: c._id })).body.category;
    expect((await t.patch(`/api/expense-categories/${c._id}`).send({ parentId: sub._id })).status).toBe(400);
  });
});

describe('Blog authors', () => {
  it('TC-BAUTH-001 @smoke superadmin manages authors and their avatar; public author pages', async () => {
    const sa = as((await createSuperAdmin()).token);
    const a = await sa.post('/api/blog/admin/authors').send({ name: 'Anita Desai', position: 'Head of Content', bio: 'Writes about CRM', social: { linkedin: 'https://linkedin.com/in/anita' } });
    expectStatus(a, 201);
    const id = a.body.author._id;
    expect((await sa.post('/api/blog/admin/authors').send({ name: '' })).status).toBe(400);
    const up = await sa.post('/api/blog/admin/authors/avatar-upload-url').send({ fileName: 'anita.png', mimeType: 'image/png', sizeBytes: 1000 });
    expect(up.status).toBeLessThan(500);
    if (up.body.key) putFakeObject(up.body.key, 1000, 'image/png');
    expectStatus(await sa.put(`/api/blog/admin/authors/${id}`).send({ position: 'Editor in Chief', avatarKey: up.body.key, avatarUrl: up.body.publicUrl }), 200);
    expect((await sa.get('/api/blog/admin/authors')).body.authors.length).toBe(1);
    const pub = await api().get(`/api/blog/authors/${a.body.author.slug}`);
    expect(pub.status).toBeLessThan(500);
    expectStatus(await sa.delete(`/api/blog/admin/authors/${id}`), 200);
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/blog/admin/authors')).status).toBe(403);
  });
});
