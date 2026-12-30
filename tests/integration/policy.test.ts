/**
 * Policy module — free-text categories, versioning, acknowledgments and
 * re-acknowledgment after content changes.
 */
import { as } from '../helpers/api';
import { createOwner, createMember, missingId } from '../helpers/factories';

const policyPayload = (o: Record<string, any> = {}) => ({ title: 'Leave Policy', category: 'HR', content: 'Apply 3 days ahead.', ...o });

describe('Policies (/api/policies)', () => {
  it('TC-POL-001 @smoke owner publishes; members are notified, see it grouped by category and acknowledge', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { isEmployee: true });
    const created = await as(owner.token).post('/api/policies').send(policyPayload());
    expect(created.status).toBe(201);
    expect(created.body.policy).toMatchObject({ version: 1, isActive: true });
    expect(JSON.stringify((await as(m.token).get('/api/notifications')).body)).toContain('New policy requires your acknowledgment');

    const mine = await as(m.token).get('/api/policies');
    expect(mine.body.categories).toEqual([{ category: 'HR', policies: [expect.objectContaining({ title: 'Leave Policy', acknowledged: false })] }]);

    const ack = await as(m.token).post(`/api/policies/${created.body.policy._id}/acknowledge`);
    expect(ack.status).toBe(201);
    expect((await as(m.token).post(`/api/policies/${created.body.policy._id}/acknowledge`)).body.message).toBe('Already acknowledged');

    const admin = await as(owner.token).get('/api/policies');
    expect(admin.body.policies[0]).toMatchObject({ acknowledgedCount: 1, totalMembers: 1 });
  });

  it('TC-POL-002 content changes bump the version and require re-acknowledgment; isActive-only does not', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { isEmployee: true });
    const p = (await as(owner.token).post('/api/policies').send(policyPayload())).body.policy;
    await as(m.token).post(`/api/policies/${p._id}/acknowledge`).expect(201);

    const upd = await as(owner.token).put(`/api/policies/${p._id}`).send({ content: 'Apply 5 days ahead.' });
    expect(upd.body).toMatchObject({ reacknowledgmentRequired: true, policy: { version: 2 } });
    const view = (await as(m.token).get('/api/policies')).body.categories[0].policies[0];
    expect(view).toMatchObject({ acknowledged: false, needsReacknowledgment: true });

    const re = await as(m.token).post(`/api/policies/${p._id}/acknowledge`);
    expect(re.body.message).toBe('Policy re-acknowledged');

    const noBump = await as(owner.token).put(`/api/policies/${p._id}`).send({ isActive: true });
    expect(noBump.body).toMatchObject({ reacknowledgmentRequired: false, policy: { version: 2 } });
  });

  it('TC-POL-003 acknowledgment report per member', async () => {
    const owner = await createOwner();
    const a = await createMember(owner, { name: 'A', isEmployee: true });
    await createMember(owner, { name: 'B', isEmployee: true });
    const p = (await as(owner.token).post('/api/policies').send(policyPayload())).body.policy;
    await as(a.token).post(`/api/policies/${p._id}/acknowledge`);
    const rep = await as(owner.token).get(`/api/policies/${p._id}/acknowledgments`);
    expect(rep.body).toMatchObject({ total: 2, acknowledgedCount: 1 });
  });

  it('TC-POL-004 deactivated policies are hidden from members and cannot be acknowledged', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { isEmployee: true });
    const p = (await as(owner.token).post('/api/policies').send(policyPayload())).body.policy;
    await as(owner.token).delete(`/api/policies/${p._id}`).expect(200);
    expect((await as(m.token).get('/api/policies')).body.categories).toEqual([]);
    expect((await as(m.token).post(`/api/policies/${p._id}/acknowledge`)).status).toBe(404);
    expect((await as(owner.token).get('/api/policies/categories')).body.categories).toEqual(['HR']);
    expect((await as(m.token).get('/api/policies/categories')).body.categories).toEqual([]);
  });

  it('TC-POL-005 validation, permissions and workspace isolation', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { isEmployee: true });
    expect((await as(owner.token).post('/api/policies').send({ title: 'x' })).status).toBe(400);
    expect((await as(m.token).post('/api/policies').send(policyPayload())).status).toBe(403);
    const p = (await as(owner.token).post('/api/policies').send(policyPayload())).body.policy;
    expect((await as(owner.token).post(`/api/policies/${p._id}/acknowledge`)).status).toBe(403); // member-only
    const stranger = await createOwner();
    expect((await as(stranger.token).put(`/api/policies/${p._id}`).send({ title: 'x' })).status).toBe(404);
    expect((await as(stranger.token).get(`/api/policies/${p._id}/acknowledgments`)).status).toBe(404);
    expect((await as(owner.token).delete(`/api/policies/${missingId()}`)).status).toBe(404);
  });

  it('TC-POL-006 clients and vendors (not employees) cannot see, acknowledge or be notified about policies', async () => {
    const owner = await createOwner();
    const employee = await createMember(owner, { isEmployee: true });
    const client = await createMember(owner, { name: 'Client' });
    const p = (await as(owner.token).post('/api/policies').send(policyPayload())).body.policy;

    expect((await as(client.token).get('/api/policies')).body.categories).toEqual([]);
    expect((await as(client.token).get('/api/policies/categories')).body.categories).toEqual([]);
    expect((await as(client.token).post(`/api/policies/${p._id}/acknowledge`)).status).toBe(403);
    expect(JSON.stringify((await as(client.token).get('/api/notifications')).body)).not.toContain('New policy');
    expect(JSON.stringify((await as(employee.token).get('/api/notifications')).body)).toContain('New policy');

    expect((await as(owner.token).get('/api/policies')).body.policies[0].totalMembers).toBe(1);
    const report = (await as(owner.token).get(`/api/policies/${p._id}/acknowledgments`)).body;
    expect(report.total).toBe(1);
  });
});
