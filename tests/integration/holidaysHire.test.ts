/**
 * Holidays (list ranges, update, delete) and hire-service requests (owner
 * edits while open, validation, comments, delete).
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember, createSuperAdmin } from '../helpers/factories';

describe('Holidays — list, update, delete', () => {
  async function withHoliday() {
    const owner = await createOwner();
    const t = as(owner.token);
    const h = await t.post('/api/holidays').send({ date: '2026-10-02', name: 'Gandhi Jayanti', description: 'National holiday' });
    expectStatus(h, 201);
    return { owner, t, id: h.body.holiday._id as string };
  }

  it('TC-HOL-010 @regression list by year or explicit range; bad ranges are 400', async () => {
    const { t } = await withHoliday();
    expect((await t.get('/api/holidays').query({ year: 2026 })).body.holidays.map((h: any) => h.name)).toContain('Gandhi Jayanti');
    expect((await t.get('/api/holidays').query({ from: '2026-10-01', to: '2026-10-31' })).body.holidays).toHaveLength(1);
    expect((await t.get('/api/holidays').query({ from: '2026-10-01' })).status).toBe(400);
    expect((await t.get('/api/holidays').query({ from: '2026-10-31', to: '2026-10-01' })).status).toBe(400);
  });

  it('TC-HOL-011 @smoke rename and move a holiday; validation and duplicates', async () => {
    const { t, id } = await withHoliday();
    const moved = await t.put(`/api/holidays/${id}`).send({ date: '2026-10-03', name: ' Gandhi Jayanti (observed) ', description: 'Moved' });
    expectStatus(moved, 200);
    expect(moved.body.holiday).toMatchObject({ date: '2026-10-03', name: 'Gandhi Jayanti (observed)' });
    expect(moved.body.leaveAdjustments).toBeTruthy();
    expect((await t.put(`/api/holidays/${id}`).send({ date: '2026-13-40' })).status).toBe(400);
    expect((await t.put(`/api/holidays/${id}`).send({ name: '  ' })).status).toBe(400);
    expect((await t.put(`/api/holidays/${id}`).send({ name: 'x'.repeat(500) })).status).toBe(400);
    expect((await t.put(`/api/holidays/${id}`).send({ description: 'x'.repeat(5000) })).status).toBe(400);
    await t.post('/api/holidays').send({ date: '2026-12-25', name: 'Christmas' });
    expect((await t.put(`/api/holidays/${id}`).send({ date: '2026-12-25' })).status).toBe(409);
    expect((await t.put('/api/holidays/nope').send({ name: 'x' })).status).toBe(404);
    expect((await t.put('/api/holidays/65f0a0a0a0a0a0a0a0a0a0a0').send({ name: 'x' })).status).toBe(404);
  });

  it('TC-HOL-012 @regression delete is soft and only for owners/admins', async () => {
    const { owner, t, id } = await withHoliday();
    const m = await createMember(owner, {});
    expect((await as(m.token).delete(`/api/holidays/${id}`)).status).toBe(403);
    expectStatus(await t.delete(`/api/holidays/${id}`), 200);
    expect((await t.delete(`/api/holidays/${id}`)).status).toBe(404);
    expect((await t.delete('/api/holidays/nope')).status).toBe(404);
    expect((await t.get('/api/holidays').query({ year: 2026 })).body.holidays).toHaveLength(0);
  });
});

describe('Hire services — editing & comments', () => {
  const payload = (o: Record<string, any> = {}) => ({
    category: 'SEO', title: 'Monthly SEO retainer', description: 'Need help ranking', requestType: 'New Service',
    contactName: 'Olivia', contactEmail: 'o@acme.test', contactPhone: '9876543210', ...o,
  });

  it('TC-HIRE-010 @regression the creator edits an open request; invalid enums are 400; locked once in progress', async () => {
    const owner = await createOwner();
    const sa = await createSuperAdmin();
    const r = await as(owner.token).post('/api/hire-services').send(payload());
    expectStatus(r, 201);
    const id = r.body.request?._id ?? r.body._id;
    const t = as(owner.token);
    const upd = await t.put(`/api/hire-services/${id}`).send({ title: 'SEO + content', priority: 'high', city: 'Pune', country: 'India', estimatedBudget: '50k', preferredContactMethod: 'Email', additionalNotes: 'ASAP' });
    expectStatus(upd, 200);
    expect(JSON.stringify(upd.body)).toContain('SEO + content');
    expect((await t.put(`/api/hire-services/${id}`).send({ requestType: 'Bribe' })).status).toBe(400);
    expect((await t.put(`/api/hire-services/${id}`).send({ priority: 'Whenever' })).status).toBe(400);
    expect((await t.put(`/api/hire-services/${id}`).send({ preferredContactMethod: 'Pigeon' })).status).toBe(400);
    expectStatus(await as(sa.token).put(`/api/hire-services/${id}`).send({ status: 'in_progress' }), 200);
    expect((await t.put(`/api/hire-services/${id}`).send({ title: 'late edit' })).status).toBe(400);
    const other = await createOwner();
    expect((await as(other.token).put(`/api/hire-services/${id}`).send({ title: 'x' })).status).toBe(404);
  });

  it('TC-HIRE-011 @regression comments: add, list, edit, delete; unread count', async () => {
    const owner = await createOwner();
    const sa = await createSuperAdmin();
    const id = (await as(owner.token).post('/api/hire-services').send(payload())).body.request?._id;
    const c = await as(owner.token).post(`/api/hire-services/${id}/comments`).send({ message: 'Any update?' });
    expectStatus(c, 201);
    const cid = c.body.comment?._id ?? c.body._id;
    expectStatus(await as(sa.token).post(`/api/hire-services/${id}/comments`).send({ message: 'Scheduling a call' }), 201);
    const list = await as(owner.token).get(`/api/hire-services/${id}/comments`);
    expectStatus(list, 200);
    expectStatus(await as(owner.token).get('/api/hire-services/unread-count'), 200);
    expectStatus(await as(owner.token).put(`/api/hire-services/${id}/comments/${cid}`).send({ message: 'Any update? (edited)' }), 200);
    expect((await as(owner.token).put(`/api/hire-services/${id}/comments/65f0a0a0a0a0a0a0a0a0a0a0`).send({ message: 'x' })).status).toBe(404);
    expectStatus(await as(owner.token).delete(`/api/hire-services/${id}/comments/${cid}`), 200);
    expectStatus(await as(sa.token).delete(`/api/hire-services/${id}`), 200);
  });
});
