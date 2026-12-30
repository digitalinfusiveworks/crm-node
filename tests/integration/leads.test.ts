/**
 * Leads module — CRUD, validation, visibility (owner / Admin / reporting chain),
 * auto-assign round robin, spam, convert-to-deal, comments, bulk ops, CSV import
 * and scheduled follow-ups.
 */
import Lead from '../../src/models/Lead';
import Deal from '../../src/models/Deal';
import User from '../../src/models/User';
import LeaveRequest from '../../src/models/LeaveRequest';
import { api, as } from '../helpers/api';
import { createOwner, createMember, missingId, FULL, READ_ONLY } from '../helpers/factories';
import { leadPayload } from '../helpers/data';
import { startOfISTDay } from '../../src/utils/istDate';

const LEADS_FULL = { leads: FULL, deals: FULL };

async function createLead(token: string, overrides: Record<string, any> = {}) {
  const res = await as(token).post('/api/leads').send(leadPayload(overrides));
  expect(res.status).toBe(201);
  return res.body.lead;
}

describe('Leads — create (POST /api/leads)', () => {
  it('TC-LEAD-001 @smoke owner creates a lead; owner & assignee default to the owner', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/leads').send(leadPayload());
    expect(res.status).toBe(201);
    expect(res.body.lead).toMatchObject({
      name: 'Aarav Mehta',
      company: 'Globex Industries',
      status: 'Not Contacted',
      source: 'Google Ads',
      countryIso: 'IN',
      ownerModel: 'User',
      assignedToModel: 'User',
      owner: { name: 'Olivia Owner' },
      assignedTo: { name: 'Olivia Owner' },
      isSpam: false,
    });
    expect(res.body.lead.activity[0]).toMatchObject({ type: 'created' });
  });

  it('TC-LEAD-002 only name is required', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/leads').send({ name: 'Just a name' })).status).toBe(201);
    const res = await as(owner.token).post('/api/leads').send({ company: 'NoName Inc' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('name is required');
  });

  it.each([
    [{ status: 'Super Hot' }, /status/],
    [{ source: 'Carrier pigeon' }, /source/],
    [{ commPrefs: { preferredContactMethod: 'Fax' } }, /preferredContactMethod/],
  ])('TC-LEAD-003 rejects invalid enum values with a readable 400 (%j)', async (override, pattern) => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/leads').send(leadPayload(override));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(pattern);
  });

  it('TC-LEAD-003b legacy statuses (Hot / Warm / Cold …) are still accepted for backward compatibility', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/leads').send(leadPayload({ status: 'Hot' }))).status).toBe(201);
  });

  it('TC-LEAD-004 validates phone and WhatsApp numbers against the country', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/leads').send(leadPayload({ phone: '123' }))).status).toBe(400);
    const wa = await as(owner.token).post('/api/leads').send(leadPayload({ whatsapp: '12', whatsappCountryIso: 'IN' }));
    expect(wa.status).toBe(400);
    expect(wa.body.message).toMatch(/^WhatsApp: /);
  });

  it('TC-LEAD-005 a member-created lead is owned by and assigned to that member', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: LEADS_FULL });
    const lead = await createLead(m.token);
    expect(lead).toMatchObject({ ownerId: m.id, ownerModel: 'TeamMember', assignedToId: m.id, assignedToModel: 'TeamMember' });
  });

  it('TC-LEAD-006 explicit assignee must belong to the workspace', async () => {
    const owner = await createOwner();
    const other = await createOwner();
    const foreign = await createMember(other);
    const res = await as(owner.token).post('/api/leads').send(leadPayload({ assignedToId: foreign.id, assignedToModel: 'TeamMember' }));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Team member not found in your workspace');
    expect((await as(owner.token).post('/api/leads').send(leadPayload({ assignedToId: foreign.id }))).status).toBe(400);
  });

  it.failing('TC-LEAD-007 [BUG] ownerModel "User" accepts ANY workspace owner id, not just this workspace\'s', async () => {
    const owner = await createOwner();
    const stranger = await createOwner();
    const res = await as(owner.token).post('/api/leads').send(leadPayload({ ownerId: stranger.id, ownerModel: 'User' }));
    expect(res.status).toBe(400);
  });

  it('TC-LEAD-008 resolves owner / assignee by display name', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { name: 'Kabir Singh' });
    const lead = await createLead(owner.token, { assignedToName: 'Kabir Singh' });
    expect(lead).toMatchObject({ assignedToId: m.id, assignedToModel: 'TeamMember' });
  });

  it('TC-LEAD-009 notifies the assignee', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: LEADS_FULL });
    await createLead(owner.token, { assignedToId: m.id, assignedToModel: 'TeamMember' });
    const notes = await as(m.token).get('/api/notifications').expect(200);
    expect(JSON.stringify(notes.body)).toContain('Lead assigned to you');
  });

  it('TC-LEAD-010 RBAC: leads:write required to create; 401 anonymous', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { leads: READ_ONLY } });
    expect((await as(reader.token).post('/api/leads').send(leadPayload())).status).toBe(403);
    expect((await api().post('/api/leads').send(leadPayload())).status).toBe(401);
  });
});

describe('Leads — auto-assign round robin', () => {
  async function workspaceWithManagers(n: number) {
    const owner = await createOwner();
    await User.updateOne({ _id: owner.id }, { 'leadAutoAssign.enabled': true });
    const managers = [];
    for (let i = 0; i < n; i++) managers.push(await createMember(owner, { accessLevel: 'Manager', permissions: { leads: FULL }, name: `Mgr ${i}` }));
    return { owner, managers: managers.sort((a, b) => a.id.localeCompare(b.id)) };
  }

  it('TC-LEAD-020 rotates new owner-created leads across eligible managers', async () => {
    const { owner, managers } = await workspaceWithManagers(2);
    const assigned = [];
    for (let i = 0; i < 4; i++) assigned.push((await createLead(owner.token)).assignedToId);
    expect(assigned).toEqual([managers[0].id, managers[1].id, managers[0].id, managers[1].id]);
  });

  it('TC-LEAD-021 skips managers on approved leave today and falls back to the owner when nobody is eligible', async () => {
    const { owner, managers } = await workspaceWithManagers(1);
    await LeaveRequest.collection.insertOne({
      workspaceId: owner.user._id, requestedBy: managers[0].member._id, status: 'approved',
      startDate: startOfISTDay(), endDate: startOfISTDay(), totalDays: 1,
    });
    const lead = await createLead(owner.token);
    expect(lead.assignedToId).toBe(owner.id);
    expect(lead.activity[0].text).toMatch(/no eligible manager available for auto-assign/);
  });

  it('TC-LEAD-022 an explicit assignee bypasses auto-assign', async () => {
    const { owner } = await workspaceWithManagers(2);
    const lead = await createLead(owner.token, { assignedToId: owner.id, assignedToModel: 'User' });
    expect(lead.assignedToId).toBe(owner.id);
  });
});

describe('Leads — list & visibility (GET /api/leads)', () => {
  it('TC-LEAD-030 @smoke lists with pagination, status counts and spam separated', async () => {
    const owner = await createOwner();
    await createLead(owner.token, { status: 'Qualified' });
    await createLead(owner.token, { status: 'Qualified' });
    const spam = await createLead(owner.token, { status: 'Contacted' });
    await as(owner.token).patch(`/api/leads/${spam._id}/spam`).expect(200);

    const res = await as(owner.token).get('/api/leads?limit=1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, page: 1, limit: 1 });
    expect(res.body.leads).toHaveLength(1);
    expect(res.body.counts).toMatchObject({ All: 2, Spam: 1 });

    const spamList = await as(owner.token).get('/api/leads?spam=true');
    expect(spamList.body.leads.map((l: any) => l._id)).toEqual([spam._id]);
  });

  // KNOWN BUG — the per-status aggregate $match receives workspaceId as a
  // string (from the JWT); aggregate() does not cast to ObjectId, so every
  // status bucket in `counts` is always 0 (only All/Spam, which use
  // countDocuments, are right). Fix: cast with new Types.ObjectId(workspaceId).
  it.failing('TC-LEAD-030b [BUG] counts reports the number of leads per status', async () => {
    const owner = await createOwner();
    await createLead(owner.token, { status: 'Qualified' });
    const res = await as(owner.token).get('/api/leads');
    expect(res.body.counts.Qualified).toBe(1);
  });

  it('TC-LEAD-031 filters by status and source; caps limit at 200', async () => {
    const owner = await createOwner();
    await createLead(owner.token, { status: 'Interested', source: 'LinkedIn' });
    await createLead(owner.token, { status: 'Contacted', source: 'Cold Call' });
    expect((await as(owner.token).get('/api/leads?status=Interested')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/leads?source=Cold%20Call')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/leads?limit=5000')).body.limit).toBe(200);
  });

  it('TC-LEAD-032 full-text search on name/company/email', async () => {
    const owner = await createOwner();
    await Lead.syncIndexes();
    await createLead(owner.token, { name: 'Zara Khan', company: 'Initech' });
    await createLead(owner.token, { name: 'Other Person', company: 'Umbrella' });
    const res = await as(owner.token).get('/api/leads?q=Initech');
    expect(res.body.leads.map((l: any) => l.name)).toEqual(['Zara Khan']);
  });

  it('TC-LEAD-033 workspace isolation: never lists or fetches another workspace\'s leads', async () => {
    const a = await createOwner();
    const b = await createOwner();
    const lead = await createLead(b.token);
    expect((await as(a.token).get('/api/leads')).body.total).toBe(0);
    expect((await as(a.token).get(`/api/leads/${lead._id}`)).status).toBe(404);
    expect((await as(a.token).put(`/api/leads/${lead._id}`).send({ name: 'pwned' })).status).toBe(404);
  });

  it('TC-LEAD-034 a regular member sees only leads assigned to self or their reporting chain', async () => {
    const owner = await createOwner();
    const manager = await createMember(owner, { accessLevel: 'Manager', permissions: LEADS_FULL, name: 'Manager' });
    const report = await createMember(owner, { permissions: LEADS_FULL, reportingManager: manager.id, name: 'Report' });
    const peer = await createMember(owner, { permissions: LEADS_FULL, name: 'Peer' });

    const mine = await createLead(owner.token, { assignedToId: manager.id, assignedToModel: 'TeamMember' });
    const reports = await createLead(owner.token, { assignedToId: report.id, assignedToModel: 'TeamMember' });
    const peers = await createLead(owner.token, { assignedToId: peer.id, assignedToModel: 'TeamMember' });
    await createLead(owner.token); // owner's own

    const asManager = await as(manager.token).get('/api/leads').expect(200);
    expect(asManager.body.leads.map((l: any) => l._id).sort()).toEqual([mine._id, reports._id].sort());
    expect((await as(report.token).get('/api/leads')).body.leads.map((l: any) => l._id)).toEqual([reports._id]);
    expect((await as(manager.token).get(`/api/leads/${peers._id}`)).status).toBe(404);
    expect((await as(owner.token).get('/api/leads')).body.total).toBe(4);
  });

  it('TC-LEAD-035 an Admin-level member sees every lead in the workspace', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    await createLead(owner.token);
    await createLead(owner.token);
    expect((await as(admin.token).get('/api/leads')).body.total).toBe(2);
  });

  it('TC-LEAD-036 GET by id: 404 unknown, 400 malformed id', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get(`/api/leads/${missingId()}`)).status).toBe(404);
    expect((await as(owner.token).get('/api/leads/not-an-id')).status).toBe(400);
  });
});

describe('Leads — update, spam, delete', () => {
  it('TC-LEAD-040 updates fields and records a change summary in the activity log', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    const res = await as(owner.token).put(`/api/leads/${lead._id}`).send({ status: 'Qualified', title: 'CEO', address: { city: 'Noida' } });
    expect(res.status).toBe(200);
    expect(res.body.lead).toMatchObject({ status: 'Qualified', title: 'CEO', address: { city: 'Noida' } });
    expect(res.body.lead.activity[0].text).toMatch(/^Updated title, status → Qualified on /);
  });

  it('TC-LEAD-041 update validates enums and assignee', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    expect((await as(owner.token).put(`/api/leads/${lead._id}`).send({ status: 'Nope' })).status).toBe(400);
    expect((await as(owner.token).put(`/api/leads/${lead._id}`).send({ assignedToId: missingId(), assignedToModel: 'TeamMember' })).status).toBe(400);
  });

  it('TC-LEAD-042 a member needs leads:update to edit', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { leads: READ_ONLY } });
    const lead = await createLead(owner.token, { assignedToId: reader.id, assignedToModel: 'TeamMember' });
    expect((await as(reader.token).get(`/api/leads/${lead._id}`)).status).toBe(200);
    expect((await as(reader.token).put(`/api/leads/${lead._id}`).send({ title: 'x' })).status).toBe(403);
  });

  it('TC-LEAD-043 spam is a toggle', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    const on = await as(owner.token).patch(`/api/leads/${lead._id}/spam`);
    expect(on.body).toMatchObject({ message: 'Lead marked as spam', lead: { isSpam: true } });
    const off = await as(owner.token).patch(`/api/leads/${lead._id}/spam`);
    expect(off.body).toMatchObject({ message: 'Lead removed from spam', lead: { isSpam: false, spammedAt: null } });
  });

  it('TC-LEAD-044 soft delete hides the lead; owner-only', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const lead = await createLead(owner.token);
    expect((await as(admin.token).delete(`/api/leads/${lead._id}`)).status).toBe(403);
    expect((await as(owner.token).delete(`/api/leads/${lead._id}`)).status).toBe(200);
    expect((await as(owner.token).get(`/api/leads/${lead._id}`)).status).toBe(404);
    expect((await as(owner.token).delete(`/api/leads/${lead._id}`)).status).toBe(404);
    expect(await Lead.countDocuments({ _id: lead._id })).toBe(1); // still in DB
  });

  it.failing('TC-LEAD-045 [BUG] a soft-deleted lead can still be edited via PUT', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    await as(owner.token).delete(`/api/leads/${lead._id}`).expect(200);
    expect((await as(owner.token).put(`/api/leads/${lead._id}`).send({ name: 'ghost' })).status).toBe(404);
  });

  it('TC-LEAD-046 permanent delete only works on spam leads', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    expect((await as(owner.token).delete(`/api/leads/${lead._id}/permanent`)).status).toBe(400);
    await as(owner.token).patch(`/api/leads/${lead._id}/spam`).expect(200);
    expect((await as(owner.token).delete(`/api/leads/${lead._id}/permanent`)).status).toBe(200);
    expect(await Lead.countDocuments({ _id: lead._id })).toBe(0);
  });
});

describe('Leads — convert to deal (POST /api/leads/:id/convert)', () => {
  it('TC-LEAD-050 @smoke converts a lead to a deal carrying contact details over', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    const res = await as(owner.token).post(`/api/leads/${lead._id}/convert`);
    expect(res.status).toBe(200);
    expect(res.body.deal).toMatchObject({
      dealName: 'Aarav Mehta — Globex Industries',
      company: 'Globex Industries',
      stage: 'lead',
      contactName: 'Aarav Mehta',
      contactEmail: lead.email,
      fromLeadId: lead._id,
    });
    expect(res.body.lead).toMatchObject({ status: 'Converted', convertedToDeal: true, dealId: res.body.deal._id });
  });

  it('TC-LEAD-051 converting twice returns 409 with the existing deal (idempotent)', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    const first = await as(owner.token).post(`/api/leads/${lead._id}/convert`).expect(200);
    const second = await as(owner.token).post(`/api/leads/${lead._id}/convert`);
    expect(second.status).toBe(409);
    expect(second.body.deal._id).toBe(first.body.deal._id);
    expect(await Deal.countDocuments({ fromLeadId: lead._id })).toBe(1);
  });

  it('TC-LEAD-052 needs leads:update AND deals:write', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { leads: FULL, deals: READ_ONLY } });
    const lead = await createLead(m.token);
    expect((await as(m.token).post(`/api/leads/${lead._id}/convert`)).status).toBe(403);
  });
});

describe('Leads — assign, activity, comments', () => {
  it('TC-LEAD-060 reassigns owner and assignee', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const lead = await createLead(owner.token);
    const res = await as(owner.token).patch(`/api/leads/${lead._id}/assign`).send({
      ownerId: owner.id, ownerModel: 'User', assignedToId: m.id, assignedToModel: 'TeamMember',
    });
    expect(res.status).toBe(200);
    expect(res.body.assignedTo).toMatchObject({ name: 'Manny Member' });
    expect(res.body.lead.activity[0].type).toBe('assigned');
  });

  it('TC-LEAD-061 assign requires the model fields', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    expect((await as(owner.token).patch(`/api/leads/${lead._id}/assign`).send({ ownerId: owner.id })).status).toBe(400);
    expect((await as(owner.token).patch(`/api/leads/${lead._id}/assign`).send({ assignedToId: owner.id })).status).toBe(400);
  });

  it('TC-LEAD-062 adds a manual activity note', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    expect((await as(owner.token).post(`/api/leads/${lead._id}/activity`).send({})).status).toBe(400);
    const res = await as(owner.token).post(`/api/leads/${lead._id}/activity`).send({ text: 'Called, left voicemail' });
    expect(res.status).toBe(201);
    expect(res.body.activity[0]).toMatchObject({ type: 'note', actor: 'Olivia Owner' });
  });

  it('TC-LEAD-063 comments: anyone with access can add; only the author can edit/delete', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const lead = await createLead(owner.token);
    const added = await as(owner.token).post(`/api/leads/${lead._id}/comments`).send({ text: '  Budget approved  ' });
    expect(added.status).toBe(201);
    const comment = added.body.lead.comments[0];
    expect(comment).toMatchObject({ text: 'Budget approved', authorName: 'Olivia Owner', authorModel: 'User' });

    expect((await as(admin.token).put(`/api/leads/${lead._id}/comments/${comment._id}`).send({ text: 'hijack' })).status).toBe(403);
    expect((await as(admin.token).delete(`/api/leads/${lead._id}/comments/${comment._id}`)).status).toBe(403);

    const edited = await as(owner.token).put(`/api/leads/${lead._id}/comments/${comment._id}`).send({ text: 'Budget approved (Q3)' });
    expect(edited.body.lead.comments[0]).toMatchObject({ text: 'Budget approved (Q3)', editedAt: expect.any(String) });
    const del = await as(owner.token).delete(`/api/leads/${lead._id}/comments/${comment._id}`);
    expect(del.body.lead.comments).toHaveLength(0);
  });

  it('TC-LEAD-064 comment validation & 404s', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    expect((await as(owner.token).post(`/api/leads/${lead._id}/comments`).send({ text: '   ' })).status).toBe(400);
    expect((await as(owner.token).put(`/api/leads/${lead._id}/comments/${missingId()}`).send({ text: 'x' })).status).toBe(404);
    expect((await as(owner.token).post(`/api/leads/${missingId()}/comments`).send({ text: 'x' })).status).toBe(404);
  });
});

describe('Leads — bulk operations', () => {
  it('TC-LEAD-070 bulk assign updates only visible leads', async () => {
    const owner = await createOwner();
    const other = await createOwner();
    const m = await createMember(owner);
    const l1 = await createLead(owner.token);
    const l2 = await createLead(owner.token);
    const foreign = await createLead(other.token);
    const res = await as(owner.token).patch('/api/leads/bulk-assign').send({
      leadIds: [l1._id, l2._id, foreign._id], assignedToId: m.id, assignedToModel: 'TeamMember',
    });
    expect(res.body.modifiedCount).toBe(2);
    expect(String((await Lead.findById(foreign._id))!.assignedToId)).toBe(other.id);
  });

  it('TC-LEAD-071 bulk endpoints require a non-empty leadIds array', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).patch('/api/leads/bulk-assign').send({ leadIds: [] })).status).toBe(400);
    expect((await as(owner.token).delete('/api/leads/bulk').send({})).status).toBe(400);
    expect((await as(owner.token).delete('/api/leads/bulk/permanent').send({ leadIds: 'x' })).status).toBe(400);
  });

  it('TC-LEAD-072 bulk soft delete, then bulk permanent delete removes only spam', async () => {
    const owner = await createOwner();
    const a = await createLead(owner.token);
    const b = await createLead(owner.token);
    await as(owner.token).patch(`/api/leads/${b._id}/spam`).expect(200);
    const soft = await as(owner.token).delete('/api/leads/bulk').send({ leadIds: [a._id] });
    expect(soft.body.deletedCount).toBe(1);
    const hard = await as(owner.token).delete('/api/leads/bulk/permanent').send({ leadIds: [a._id, b._id] });
    expect(hard.body.deletedCount).toBe(1);
    expect(await Lead.countDocuments({ _id: a._id })).toBe(1);
  });
});

describe('Leads — import (POST /api/leads/import)', () => {
  it('TC-LEAD-080 @smoke imports new rows, updates changed matches, reports unchanged and skipped', async () => {
    const owner = await createOwner();
    const existing = await createLead(owner.token, { email: 'match@acme.test', title: 'Old title', phone: undefined, countryIso: undefined });

    const res = await as(owner.token).post('/api/leads/import').send({
      leads: [
        { name: 'New One', email: 'new@acme.test', company: 'Acme', status: 'Qualified' },
        { name: existing.name, email: 'MATCH@acme.test', title: 'New title' },
        { name: 'New One', email: 'new@acme.test', company: 'Acme', status: 'Qualified' },
        { email: 'noname@acme.test' },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ created: 1, updatedCount: 1, duplicateCount: 1, skippedCount: 1 });
    expect(res.body.duplicates[0]).toMatchObject({ row: 3, reason: expect.stringMatching(/no changes$/) });
    expect(res.body.skipped).toEqual([{ row: 4, reason: 'Missing name' }]);
    expect((await Lead.findById(existing._id))!.title).toBe('New title');
    const created = await Lead.findOne({ email: 'new@acme.test' });
    expect(created).toMatchObject({ source: 'Data Import', status: 'Qualified' });
  });

  it('TC-LEAD-081 unknown statuses are dropped rather than failing the row', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/leads/import').send({ leads: [{ name: 'X', status: 'Super Hot' }] });
    expect(res.status).toBe(201);
    expect(res.body.leads[0].status).toBeUndefined();
  });

  it('TC-LEAD-082 rejects empty, all-invalid and oversized (>1000) imports', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/leads/import').send({ leads: [] })).status).toBe(400);
    expect((await as(owner.token).post('/api/leads/import').send({ leads: [{ email: 'a@b.c' }] })).body.message).toBe('No valid rows found');
    const big = Array.from({ length: 1001 }, (_, i) => ({ name: `L${i}` }));
    expect((await as(owner.token).post('/api/leads/import').send({ leads: big })).status).toBe(400);
  });
});

describe('Leads — scheduled follow-ups', () => {
  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

  it('TC-LEAD-090 sets, buckets and clears follow-up dates', async () => {
    const owner = await createOwner();
    const overdue = await createLead(owner.token);
    const today = await createLead(owner.token);
    const upcoming = await createLead(owner.token);
    await as(owner.token).patch(`/api/leads/${overdue._id}/follow-up`).send({ followUpDate: inDays(-2) }).expect(200);
    await as(owner.token).patch(`/api/leads/${today._id}/follow-up`).send({ followUpDate: new Date(startOfISTDay().getTime() + 12 * 3600_000).toISOString() }).expect(200);
    await as(owner.token).patch(`/api/leads/${upcoming._id}/follow-up`).send({ followUpDate: inDays(3) }).expect(200);

    const summary = await as(owner.token).get('/api/leads/follow-ups/summary');
    expect(summary.body).toEqual({ overdue: 1, today: 1, upcoming: 1 });
    const list = await as(owner.token).get('/api/leads/follow-ups?bucket=overdue');
    expect(list.body.items.map((l: any) => l._id)).toEqual([overdue._id]);

    await as(owner.token).patch(`/api/leads/${overdue._id}/follow-up`).send({ followUpDate: null }).expect(200);
    expect((await as(owner.token).get('/api/leads/follow-ups/summary')).body.overdue).toBe(0);
  });

  it('TC-LEAD-091 converted leads drop out of follow-up buckets', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    await as(owner.token).patch(`/api/leads/${lead._id}/follow-up`).send({ followUpDate: inDays(-1) }).expect(200);
    await as(owner.token).post(`/api/leads/${lead._id}/convert`).expect(200);
    expect((await as(owner.token).get('/api/leads/follow-ups/summary')).body.overdue).toBe(0);
  });

  it('TC-LEAD-092 validates the date and bucket', async () => {
    const owner = await createOwner();
    const lead = await createLead(owner.token);
    expect((await as(owner.token).patch(`/api/leads/${lead._id}/follow-up`).send({ followUpDate: 'tomorrow-ish' })).status).toBe(400);
    expect((await as(owner.token).get('/api/leads/follow-ups?bucket=someday')).status).toBe(400);
    expect((await as(owner.token).patch(`/api/leads/${missingId()}/follow-up`).send({ followUpDate: inDays(1) })).status).toBe(404);
  });
});

describe('Leads — follow-ups by team members', () => {
  const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

  it('TC-LEAD-093 a view-only member can schedule a follow-up and is recorded as its creator', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { leads: READ_ONLY } });
    const lead = await createLead(owner.token, { assignedToId: m.id, assignedToModel: 'TeamMember' });

    const res = await as(m.token).patch(`/api/leads/${lead._id}/follow-up`).send({ followUpDate: tomorrow() });
    expect(res.status).toBe(200);
    expect(res.body.lead.followUpCreatedByName).toBeTruthy();
    const creator = res.body.lead.followUpCreatedByName;

    const moved = await as(owner.token).patch(`/api/leads/${lead._id}/follow-up`).send({ followUpDate: tomorrow() });
    expect(moved.body.lead).toMatchObject({ followUpCreatedByName: creator, followUpUpdatedByName: 'Olivia Owner' });
  });

  it('TC-LEAD-094 lists followed leads with follower names, limited to what the caller can see', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { leads: READ_ONLY } });
    const mine = await createLead(owner.token, { assignedToId: m.id, assignedToModel: 'TeamMember' });
    const other = await createLead(owner.token);
    await as(m.token).post('/api/notifications/watch').send({ module: 'lead', entityId: mine._id }).expect(200);
    await as(owner.token).post('/api/notifications/watch').send({ module: 'lead', entityId: other._id }).expect(200);

    const forMember = await as(m.token).get('/api/leads/follow-ups/following');
    expect(forMember.body.items.map((l: any) => l._id)).toEqual([mine._id]);
    expect(forMember.body.items[0].followers).toHaveLength(1);
    expect((await as(owner.token).get('/api/leads/follow-ups/following')).body.total).toBe(2);
  });
});
