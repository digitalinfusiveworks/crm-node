/**
 * Deals module — pipeline CRUD, stage moves & probability, won/lost outcome
 * (auto-creates a Client), spam, comments, visibility and follow-ups.
 */
import Deal from '../../src/models/Deal';
import Client from '../../src/models/Client';
import { api, as } from '../helpers/api';
import { createOwner, createMember, missingId, FULL, READ_ONLY } from '../helpers/factories';
import { dealPayload, leadPayload } from '../helpers/data';

async function createDeal(token: string, overrides: Record<string, any> = {}) {
  const res = await as(token).post('/api/deals').send(dealPayload(overrides));
  expect(res.status).toBe(201);
  return res.body.deal;
}

it('keeps repeat Won requests idempotent and computes win rate from closed outcomes', async () => {
  const owner = await createOwner();
  const t = as(owner.token);
  const deal = await createDeal(owner.token);
  await createDeal(owner.token, { dealName: 'Still open' });
  const path = `/api/deals/${deal._id}/outcome/won`;
  expect((await t.patch(path)).status).toBe(200);
  const before = await Deal.findById(deal._id).lean();
  expect((await t.patch(path)).status).toBe(200);
  const after = await Deal.findById(deal._id).lean();
  expect(after?.stageEnteredAt).toEqual(before?.stageEnteredAt);
  expect(after?.activity.filter(event => event.type === 'won')).toHaveLength(1);
  expect((await t.get('/api/deals')).body.winRate).toBe(100);
});

describe('Deals — create & read', () => {
  it('TC-DEAL-001 @smoke creates a deal with defaults (stage lead, Mid-market, computed probability)', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/deals').send(dealPayload());
    expect(res.status).toBe(201);
    expect(res.body.deal).toMatchObject({
      dealName: 'Globex — CRM rollout', company: 'Globex Industries', stage: 'lead', segment: 'Mid-market',
      ownerModel: 'User', ownerId: owner.id, owner: { name: 'Olivia Owner' },
      probability: 26, // lead 10 + Mid-market 8 + has contact 8
    });
    expect(res.body.deal.probabilityFactors.map((f: any) => f.name)).toEqual(['Stage momentum', 'Deal-size fit', 'Engagement']);
  });

  it('TC-DEAL-002 company is required; dealName defaults to "Untitled deal"', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/deals').send({ dealName: 'x' })).status).toBe(400);
    expect((await createDeal(owner.token, { dealName: undefined })).dealName).toBe('Untitled deal');
  });

  it('TC-DEAL-003 rejects invalid stage/segment enums and bad contact phone', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/deals').send(dealPayload({ stage: 'closing' }))).status).toBe(400);
    expect((await as(owner.token).post('/api/deals').send(dealPayload({ segment: 'Huge' }))).status).toBe(400);
    expect((await as(owner.token).post('/api/deals').send(dealPayload({ contactPhone: '1', contactCountryIso: 'IN' }))).status).toBe(400);
  });

  it('TC-DEAL-004 a member-created deal is owned by the member; foreign owner rejected', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { deals: FULL } });
    expect((await createDeal(m.token)).ownerId).toBe(m.id);
    const foreign = await createMember(await createOwner());
    const res = await as(owner.token).post('/api/deals').send(dealPayload({ ownerId: foreign.id, ownerModel: 'TeamMember' }));
    expect(res.status).toBe(400);
  });

  it('TC-DEAL-005 list returns pipeline metrics and excludes spam', async () => {
    const owner = await createOwner();
    await createDeal(owner.token, { value: '$10K' });
    await createDeal(owner.token, { value: '$1M' });
    const spam = await createDeal(owner.token, { value: '$5,000' });
    await as(owner.token).patch(`/api/deals/${spam._id}/spam`).expect(200);
    const res = await as(owner.token).get('/api/deals');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, totalVal: 1_010_000, avgDeal: 505_000, won: 0, winRate: 0, counts: { All: 2, Spam: 1 } });
  });

  it('TC-DEAL-006 filters by stage/segment and searches company/dealName', async () => {
    const owner = await createOwner();
    await createDeal(owner.token, { company: 'Initech', stage: 'prop', segment: 'SMB' });
    await createDeal(owner.token, { company: 'Umbrella' });
    expect((await as(owner.token).get('/api/deals?stage=prop')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/deals?segment=SMB')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/deals?q=umbr')).body.deals[0].company).toBe('Umbrella');
  });

  it('TC-DEAL-007 visibility: members only see deals they (or their reports) own; isolation across workspaces', async () => {
    const owner = await createOwner();
    const a = await createMember(owner, { permissions: { deals: FULL } });
    const b = await createMember(owner, { permissions: { deals: FULL } });
    const aDeal = await createDeal(a.token);
    await createDeal(b.token);
    expect((await as(a.token).get('/api/deals')).body.deals.map((d: any) => d._id)).toEqual([aDeal._id]);
    expect((await as(b.token).get(`/api/deals/${aDeal._id}`)).status).toBe(404);
    expect((await as(owner.token).get('/api/deals')).body.total).toBe(2);
    const stranger = await createOwner();
    expect((await as(stranger.token).get(`/api/deals/${aDeal._id}`)).status).toBe(404);
  });

  it('TC-DEAL-008 RBAC: deals:read to list, deals:write to create', async () => {
    const owner = await createOwner();
    const none = await createMember(owner, { permissions: {} });
    const reader = await createMember(owner, { permissions: { deals: READ_ONLY } });
    expect((await as(none.token).get('/api/deals')).status).toBe(403);
    expect((await as(reader.token).get('/api/deals')).status).toBe(200);
    expect((await as(reader.token).post('/api/deals').send(dealPayload())).status).toBe(403);
    expect((await api().get('/api/deals')).status).toBe(401);
  });
});

describe('Deals — update & pipeline', () => {
  it('TC-DEAL-010 updates fields; ignores unknown stage/segment values on PUT', async () => {
    const owner = await createOwner();
    const deal = await createDeal(owner.token);
    const res = await as(owner.token).put(`/api/deals/${deal._id}`).send({ value: '$50,000', stage: 'bogus', segment: 'SMB' });
    expect(res.status).toBe(200);
    expect(res.body.deal).toMatchObject({ value: '$50,000', stage: 'lead', segment: 'SMB' });
    expect(res.body.deal.activity[0].text).toMatch(/^Updated value → \$50,000, segment → SMB on /);
  });

  it('TC-DEAL-011 @smoke moves through the pipeline and recomputes probability', async () => {
    const owner = await createOwner();
    const deal = await createDeal(owner.token);
    const res = await as(owner.token).patch(`/api/deals/${deal._id}/move-stage`).send({ stage: 'neg' });
    expect(res.status).toBe(200);
    expect(res.body.deal).toMatchObject({ stage: 'neg', probability: 86 });
    expect(res.body.deal.activity[0]).toMatchObject({ type: 'moved', text: expect.stringMatching(/^Moved from lead → neg/) });
    const same = await as(owner.token).patch(`/api/deals/${deal._id}/move-stage`).send({ stage: 'neg' });
    expect(same.body.message).toBe('No change');
  });

  it('TC-DEAL-012 move-stage validates the stage', async () => {
    const owner = await createOwner();
    const deal = await createDeal(owner.token);
    const res = await as(owner.token).patch(`/api/deals/${deal._id}/move-stage`).send({ stage: 'closed' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('stage must be one of: lead, qual, prop, neg, won, lost');
  });

  it('TC-DEAL-013 stage change notifies the deal owner', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { deals: FULL } });
    const deal = await createDeal(m.token);
    await as(owner.token).patch(`/api/deals/${deal._id}/move-stage`).send({ stage: 'qual' }).expect(200);
    expect(JSON.stringify((await as(m.token).get('/api/notifications')).body)).toContain('Deal stage changed');
  });
});

describe('Deals — outcome & convert to client', () => {
  const convert = async (token: string, dealId: string, extra: Record<string, any> = {}) => {
    const pre = await as(token).get(`/api/deals/${dealId}/client-prefill`);
    expect(pre.status).toBe(200);
    return as(token).post('/api/clients').send({ ...pre.body.prefill, sourceDealId: dealId, ...extra });
  };

  it('TC-DEAL-020 @smoke marking Won sets probability 100 (no client is created implicitly)', async () => {
    const owner = await createOwner();
    const deal = await createDeal(owner.token, { company: 'Wonka Ltd' });
    const res = await as(owner.token).patch(`/api/deals/${deal._id}/outcome/won`);
    expect(res.status).toBe(200);
    expect(res.body.deal).toMatchObject({ stage: 'won', probability: 100 });
    expect(await Client.countDocuments()).toBe(0);
  });

  it('TC-DEAL-020b @smoke a Won deal converts to a client via client-prefill → POST /api/clients', async () => {
    const owner = await createOwner();
    const deal = await createDeal(owner.token, { company: 'Wonka Ltd' });
    await as(owner.token).patch(`/api/deals/${deal._id}/outcome/won`).expect(200);
    const pre = await as(owner.token).get(`/api/deals/${deal._id}/client-prefill`);
    expect(pre.body).toMatchObject({ alreadyConverted: false, prefill: { companyName: 'Wonka Ltd', contactName: 'Aarav Mehta' } });
    const created = await convert(owner.token, deal._id);
    expect(created.status).toBe(201);
    const client = await Client.findOne({ workspaceId: owner.id });
    expect(client).toMatchObject({ companyName: 'Wonka Ltd', companyNameKey: 'wonka ltd', status: 'Active' });
    expect(String(client!.sourceDealId)).toBe(deal._id);
    const again = await as(owner.token).get(`/api/deals/${deal._id}/client-prefill`);
    expect(again.body).toMatchObject({ alreadyConverted: true, client: { _id: String(client!._id) } });
    const dup = await as(owner.token).post('/api/clients').send({ companyName: 'Wonka Ltd', sourceDealId: deal._id });
    expect(dup.status).toBe(409);
  });

  it('TC-DEAL-021 a second Won deal for the same company can be linked to the existing client', async () => {
    const owner = await createOwner();
    const d1 = await createDeal(owner.token, { company: 'Wonka Ltd' });
    const d2 = await createDeal(owner.token, { company: '  WONKA   ltd ' });
    await as(owner.token).patch(`/api/deals/${d1._id}/outcome/won`).expect(200);
    await as(owner.token).patch(`/api/deals/${d2._id}/outcome/won`).expect(200);
    await convert(owner.token, d1._id).then((r) => expect(r.status).toBe(201));
    const dup = await convert(owner.token, d2._id);
    expect(dup.body).toMatchObject({ duplicate: true });
    const linked = await convert(owner.token, d2._id, { linkToExisting: true });
    expect(linked.body).toMatchObject({ linked: true });
    expect(await Client.countDocuments({ workspaceId: owner.id })).toBe(1);
  });

  it('TC-DEAL-022 a converted deal that came from a lead traces lead → deal → client', async () => {
    const owner = await createOwner();
    const lead = (await as(owner.token).post('/api/leads').send(leadPayload({ company: 'Trace Co' }))).body.lead;
    const deal = (await as(owner.token).post(`/api/leads/${lead._id}/convert`)).body.deal;
    await as(owner.token).patch(`/api/deals/${deal._id}/outcome/won`).expect(200);
    await convert(owner.token, deal._id).then((r) => expect(r.status).toBe(201));
    const client = await Client.findOne({ workspaceId: owner.id });
    expect(String(client!.sourceLeadId)).toBe(lead._id);
  });

  it('TC-DEAL-023 marking Lost sets probability 0; only won deals can be converted', async () => {
    const owner = await createOwner();
    const deal = await createDeal(owner.token);
    const res = await as(owner.token).patch(`/api/deals/${deal._id}/outcome/lost`);
    expect(res.body.deal).toMatchObject({ stage: 'lost', probability: 0 });
    expect((await as(owner.token).get(`/api/deals/${deal._id}/client-prefill`)).status).toBe(400);
    expect((await as(owner.token).post('/api/clients').send({ companyName: 'X', sourceDealId: deal._id })).body.message).toBe('Only a won deal can be converted to a client');
  });

  it('TC-DEAL-024 invalid outcome → 400; unknown deal → 404', async () => {
    const owner = await createOwner();
    const deal = await createDeal(owner.token);
    expect((await as(owner.token).patch(`/api/deals/${deal._id}/outcome/maybe`)).status).toBe(400);
    expect((await as(owner.token).patch(`/api/deals/${missingId()}/outcome/won`)).status).toBe(404);
  });
});

describe('Deals — spam, delete, comments', () => {
  it('TC-DEAL-030 spam toggle and permanent delete (spam only, owner only)', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const deal = await createDeal(owner.token);
    expect((await as(owner.token).delete(`/api/deals/${deal._id}/permanent`)).status).toBe(400);
    expect((await as(owner.token).patch(`/api/deals/${deal._id}/spam`)).body.deal.isSpam).toBe(true);
    expect((await as(admin.token).delete(`/api/deals/${deal._id}/permanent`)).status).toBe(403);
    expect((await as(owner.token).delete(`/api/deals/${deal._id}/permanent`)).status).toBe(200);
    expect(await Deal.countDocuments({ _id: deal._id })).toBe(0);
  });

  it('TC-DEAL-031 soft delete and bulk permanent delete', async () => {
    const owner = await createOwner();
    const a = await createDeal(owner.token);
    const b = await createDeal(owner.token);
    await as(owner.token).delete(`/api/deals/${a._id}`).expect(200);
    expect((await as(owner.token).get(`/api/deals/${a._id}`)).status).toBe(404);
    await as(owner.token).patch(`/api/deals/${b._id}/spam`).expect(200);
    expect((await as(owner.token).delete('/api/deals/bulk/permanent').send({ dealIds: [] })).status).toBe(400);
    const res = await as(owner.token).delete('/api/deals/bulk/permanent').send({ dealIds: [a._id, b._id] });
    expect(res.body.deletedCount).toBe(1);
  });

  it('TC-DEAL-032 comments are author-only for edit/delete', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { accessLevel: 'Admin' });
    const deal = await createDeal(owner.token);
    const added = await as(m.token).post(`/api/deals/${deal._id}/comments`).send({ text: 'Sent proposal' });
    expect(added.status).toBe(201);
    const c = added.body.deal.comments[0];
    expect(c).toMatchObject({ authorModel: 'TeamMember', authorName: 'Manny Member' });
    expect((await as(owner.token).put(`/api/deals/${deal._id}/comments/${c._id}`).send({ text: 'x' })).status).toBe(403);
    expect((await as(m.token).put(`/api/deals/${deal._id}/comments/${c._id}`).send({ text: 'Sent v2' })).status).toBe(200);
    expect((await as(m.token).delete(`/api/deals/${deal._id}/comments/${c._id}`)).status).toBe(200);
    expect((await as(m.token).post(`/api/deals/${deal._id}/comments`).send({ text: '' })).status).toBe(400);
  });

  it('TC-DEAL-033 follow-up summary excludes won/lost deals', async () => {
    const owner = await createOwner();
    const open = await createDeal(owner.token);
    const won = await createDeal(owner.token);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    await as(owner.token).patch(`/api/deals/${open._id}/follow-up`).send({ followUpDate: yesterday }).expect(200);
    await as(owner.token).patch(`/api/deals/${won._id}/follow-up`).send({ followUpDate: yesterday }).expect(200);
    await as(owner.token).patch(`/api/deals/${won._id}/outcome/won`).expect(200);
    expect((await as(owner.token).get('/api/deals/follow-ups/summary')).body.overdue).toBe(1);
    expect((await as(owner.token).get('/api/deals/follow-ups?bucket=overdue')).body.items[0]._id).toBe(open._id);
  });
});

describe('Deals — lead history after conversion', () => {
  it('TC-DEAL-040 @regression a converted deal shows the lead comments from before and after conversion', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const lead = await t.post('/api/leads').send(leadPayload());
    expect(lead.status).toBe(201);
    const leadId = lead.body.lead._id;
    await t.post(`/api/leads/${leadId}/comments`).send({ text: 'Spoke on the phone — budget approved' });
    const conv = await t.post(`/api/leads/${leadId}/convert`);
    expect(conv.status).toBe(200);
    const dealId = conv.body.deal._id;
    await t.post(`/api/leads/${leadId}/comments`).send({ text: 'Follow-up after conversion' });
    const hist = await t.get(`/api/deals/${dealId}/lead-history`);
    expect(hist.status).toBe(200);
    expect(JSON.stringify(hist.body)).toContain('budget approved');
    expect(JSON.stringify(hist.body)).toContain('Follow-up after conversion');
    const plain = (await t.post('/api/deals').send(dealPayload())).body;
    const pid = plain.deal?._id ?? plain._id;
    if (pid) expect((await t.get(`/api/deals/${pid}/lead-history`)).status).toBeLessThan(500);
  });
});
