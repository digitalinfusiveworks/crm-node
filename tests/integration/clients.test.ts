/**
 * Client Directory — manual create with duplicate detection, list/search/sort,
 * update, status, lead linking, activity, comments, logo upload validation,
 * workspace isolation and soft delete.
 */
import Client from '../../src/models/Client';
import { api, as } from '../helpers/api';
import { createOwner, createMember, missingId, FULL, READ_ONLY } from '../helpers/factories';
import { leadPayload } from '../helpers/data';
import { putFakeObject } from '../mocks/s3Service';

const clientPayload = (o: Record<string, any> = {}) => ({
  companyName: 'Stark Industries',
  industry: 'Manufacturing',
  contactName: 'Pepper Potts',
  contactEmail: 'pepper@stark.test',
  clientTier: 'Premium',
  tags: ['vip'],
  ...o,
});

async function createClient(token: string, o: Record<string, any> = {}) {
  const res = await as(token).post('/api/clients').send(clientPayload(o));
  expect(res.status).toBe(201);
  return res.body.client;
}

describe('Clients — create (POST /api/clients)', () => {
  it('TC-CLIENT-001 @smoke creates a client with a normalized duplicate key and a "created" activity', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/clients').send(clientPayload({ companyName: '  Stark   Industries ' }));
    expect(res.status).toBe(201);
    expect(res.body.client).toMatchObject({
      companyName: 'Stark   Industries', companyNameKey: 'stark industries', status: 'Active', clientTier: 'Premium', logoUrl: null,
    });
    expect(res.body.client.activity[0]).toMatchObject({ type: 'created', actor: 'Olivia Owner' });
  });

  it('TC-CLIENT-002 a duplicate company name returns the existing client (200, duplicate:true)', async () => {
    const owner = await createOwner();
    const first = await createClient(owner.token);
    const res = await as(owner.token).post('/api/clients').send(clientPayload({ companyName: 'STARK industries' }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ duplicate: true, existingClient: { _id: first._id } });
    expect(await Client.countDocuments({ workspaceId: owner.id })).toBe(1);
  });

  it('TC-CLIENT-003 force:true past the duplicate check is still blocked by the DB unique index (409)', async () => {
    const owner = await createOwner();
    await createClient(owner.token);
    const res = await as(owner.token).post('/api/clients').send(clientPayload({ force: true }));
    expect(res.status).toBe(409);
  });

  it('TC-CLIENT-004 the same company can exist in two workspaces', async () => {
    await createClient((await createOwner()).token);
    await createClient((await createOwner()).token);
  });

  it.each([
    [{ companyName: '   ' }, 'companyName is required'],
    [{ clientTier: 'Gold' }, 'clientTier must be one of: Standard, Premium, Enterprise'],
    [{ contactPhone: '12', contactCountryIso: 'IN' }, 'Phone number must be exactly 10 digits for India'],
    [{ sourceLeadId: missingId() }, 'sourceLeadId not found in your workspace'],
  ])('TC-CLIENT-005 validation %j → 400', async (o, message) => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/clients').send(clientPayload(o));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-CLIENT-006 links a source lead at creation', async () => {
    const owner = await createOwner();
    const lead = (await as(owner.token).post('/api/leads').send(leadPayload())).body.lead;
    const client = await createClient(owner.token, { sourceLeadId: lead._id });
    expect(client.sourceLeadId).toBe(lead._id);
  });

  it('TC-CLIENT-007 logo must be an uploaded image within limits', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/clients').send(clientPayload({ logoKey: 'missing/key.png' }))).body.message).toMatch(/not found in S3/);
    putFakeObject('logos/big.png', 6 * 1024 * 1024, 'image/png');
    expect((await as(owner.token).post('/api/clients').send(clientPayload({ logoKey: 'logos/big.png' }))).status).toBe(400);
    putFakeObject('logos/ok.png', 1000, 'image/png');
    const client = await createClient(owner.token, { logoKey: 'logos/ok.png' });
    expect(client.logoUrl).toContain('logos/ok.png');
  });

  it('TC-CLIENT-008 RBAC: clients:write to create, clients:read to view', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { clients: READ_ONLY } });
    const none = await createMember(owner, { permissions: {} });
    expect((await as(reader.token).post('/api/clients').send(clientPayload())).status).toBe(403);
    expect((await as(reader.token).get('/api/clients')).status).toBe(200);
    expect((await as(none.token).get('/api/clients')).status).toBe(403);
    expect((await api().get('/api/clients')).status).toBe(401);
  });
});

describe('Clients — list, get, update, status', () => {
  it('TC-CLIENT-010 lists with search, filters and sort', async () => {
    const owner = await createOwner();
    await createClient(owner.token, { companyName: 'Beta Corp', industry: 'Retail', clientTier: 'Standard' });
    await createClient(owner.token, { companyName: 'Alpha LLC', contactName: 'Tony', clientTier: 'Enterprise' });
    expect((await as(owner.token).get('/api/clients?sort=name')).body.clients.map((c: any) => c.companyName)).toEqual(['Alpha LLC', 'Beta Corp']);
    expect((await as(owner.token).get('/api/clients?q=tony')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/clients?industry=retail')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/clients?clientTier=Enterprise')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/clients?status=Gone')).status).toBe(400);
  });

  it('TC-CLIENT-011 another workspace cannot read, update or delete a client', async () => {
    const owner = await createOwner();
    const stranger = await createOwner();
    const c = await createClient(owner.token);
    expect((await as(stranger.token).get(`/api/clients/${c._id}`)).status).toBe(404);
    expect((await as(stranger.token).put(`/api/clients/${c._id}`).send({ notes: 'x' })).status).toBe(404);
    expect((await as(stranger.token).delete(`/api/clients/${c._id}`)).status).toBe(404);
    expect((await as(stranger.token).get('/api/clients')).body.total).toBe(0);
  });

  it('TC-CLIENT-012 update logs changes and duplicate-checks a rename', async () => {
    const owner = await createOwner();
    await createClient(owner.token, { companyName: 'Taken Inc' });
    const c = await createClient(owner.token, { companyName: 'Mine Inc' });
    const dup = await as(owner.token).put(`/api/clients/${c._id}`).send({ companyName: 'taken inc' });
    expect(dup.body).toMatchObject({ duplicate: true });
    const ok = await as(owner.token).put(`/api/clients/${c._id}`).send({ companyName: 'Mine Holdings', clientTier: 'Enterprise' });
    expect(ok.status).toBe(200);
    expect(ok.body.client).toMatchObject({ companyName: 'Mine Holdings', companyNameKey: 'mine holdings', clientTier: 'Enterprise' });
    expect(ok.body.client.activity[0].text).toMatch(/^Updated company name, tier → Enterprise/);
  });

  it('TC-CLIENT-013 status transitions Active → Churned with an activity entry', async () => {
    const owner = await createOwner();
    const c = await createClient(owner.token);
    expect((await as(owner.token).patch(`/api/clients/${c._id}/status`).send({ status: 'Lost' })).status).toBe(400);
    const res = await as(owner.token).patch(`/api/clients/${c._id}/status`).send({ status: 'Churned' });
    expect(res.body.client.status).toBe('Churned');
    expect(res.body.client.activity[0].type).toBe('status_changed');
    expect((await as(owner.token).patch(`/api/clients/${c._id}/status`).send({ status: 'Churned' })).body.message).toBe('No change');
    expect((await as(owner.token).get('/api/clients?status=Churned')).body.total).toBe(1);
  });

  it('TC-CLIENT-014 link-lead requires a lead in the same workspace', async () => {
    const owner = await createOwner();
    const other = await createOwner();
    const c = await createClient(owner.token);
    const foreignLead = (await as(other.token).post('/api/leads').send(leadPayload())).body.lead;
    expect((await as(owner.token).post(`/api/clients/${c._id}/link-lead`).send({})).status).toBe(400);
    expect((await as(owner.token).post(`/api/clients/${c._id}/link-lead`).send({ leadId: foreignLead._id })).status).toBe(404);
    const lead = (await as(owner.token).post('/api/leads').send(leadPayload())).body.lead;
    const res = await as(owner.token).post(`/api/clients/${c._id}/link-lead`).send({ leadId: lead._id });
    expect(res.body.client).toMatchObject({ sourceLeadId: lead._id });
  });
});

describe('Clients — activity, comments, delete', () => {
  it('TC-CLIENT-020 manual activity notes', async () => {
    const owner = await createOwner();
    const c = await createClient(owner.token);
    expect((await as(owner.token).post(`/api/clients/${c._id}/activity`).send({ text: ' ' })).status).toBe(400);
    const res = await as(owner.token).post(`/api/clients/${c._id}/activity`).send({ text: 'QBR scheduled' });
    expect(res.status).toBe(201);
    expect(res.body.client.activity[0]).toMatchObject({ text: 'QBR scheduled', type: 'note' });
  });

  it('TC-CLIENT-021 comments: author-only edit/delete', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { clients: FULL } });
    const c = await createClient(owner.token);
    const added = await as(owner.token).post(`/api/clients/${c._id}/comments`).send({ text: 'Renewal due' });
    const comment = added.body.client.comments[0];
    expect((await as(m.token).delete(`/api/clients/${c._id}/comments/${comment._id}`)).status).toBe(403);
    expect((await as(owner.token).put(`/api/clients/${c._id}/comments/${comment._id}`).send({ text: 'Renewal in May' })).body.client.comments[0].text).toBe('Renewal in May');
    expect((await as(owner.token).delete(`/api/clients/${c._id}/comments/${comment._id}`)).body.client.comments).toHaveLength(0);
    expect((await as(owner.token).delete(`/api/clients/${c._id}/comments/${missingId()}`)).status).toBe(404);
  });

  it('TC-CLIENT-022 soft delete is owner-only and frees the company name', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const c = await createClient(owner.token);
    expect((await as(admin.token).delete(`/api/clients/${c._id}`)).status).toBe(403);
    expect((await as(owner.token).delete(`/api/clients/${c._id}`)).status).toBe(200);
    expect((await as(owner.token).get(`/api/clients/${c._id}`)).status).toBe(404);
    await createClient(owner.token); // same name allowed again
  });
});
