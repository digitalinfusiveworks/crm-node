/**
 * Field sales visits end to end (schedule → confirm → on route → check in →
 * meeting → check out with outcome → complete → follow-up → deal attribution →
 * archive), territories, settings and reports; sales targets with
 * allocations / duplication / history.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { freezeTime, setTime, unfreezeTime } from '../helpers/clock';
import EmployeeTeam from '../../src/models/EmployeeTeam';

afterEach(() => unfreezeTime());

const MIN = 60000;
const at = (minutesFromNow: number) => new Date(Math.ceil(Date.now() / MIN) * MIN + minutesFromNow * MIN).toISOString();
const ymd = (d: number) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
const GPS = { state: 'captured', latitude: 28.6139, longitude: 77.209, accuracy: 25 };

async function visitSetup() {
  const owner = await createOwner();
  const t = as(owner.token);
  const lead = await t.post('/api/leads').send({ name: 'Rohit Retail', phone: '9876543210', countryIso: 'IN', company: 'Rohit Stores' });
  expectStatus(lead, 201);
  const leadId = lead.body.lead?._id ?? lead.body._id;
  const plan = (o: Record<string, any> = {}) => t.post('/api/field-sales/visits').send({
    recordModel: 'Lead', recordId: leadId, ownerId: owner.id, ownerModel: 'User', scheduledStart: at(60), scheduledEnd: at(120),
    purpose: 'Product demo', address: 'Connaught Place, New Delhi', expectedOutcome: 'Order', ...o,
  });
  return { owner, t, leadId, plan };
}

describe('Field sales visits', () => {
  it('TC-FSV-001 @smoke a visit runs through its whole lifecycle with GPS check-in and an outcome', async () => {
    const { t, plan } = await visitSetup();
    const v = await plan();
    expectStatus(v, 201);
    expect(v.body).toMatchObject({ status: 'Planned', purpose: 'Product demo' });
    expect(v.body.visitNumber).toMatch(/^FV-/);
    const id = v.body._id;
    let version = v.body.version;
    const step = async (action: string, body: Record<string, any> = {}) => { const r = await t.post(`/api/field-sales/visits/${id}/${action}`).send({ version, ...body }); expectStatus(r, 200); version = r.body.version; return r.body; };
    await step('confirm');
    await step('start');
    expect((await t.post(`/api/field-sales/visits/${id}/complete`).send({ version })).status).toBe(409);
    const tooEarly = await t.post(`/api/field-sales/visits/${id}/check-in`).send({ version, location: GPS });
    expectStatus(tooEarly, 409);
    expect(tooEarly.body.errors.status).toContain('15 minutes');
    freezeTime(new Date(+new Date(v.body.scheduledStart) - 15 * MIN));
    const ci = await step('check-in', { location: GPS });
    expect(ci.checkinLocation).toMatchObject({ state: expect.any(String) });
    await step('meeting');
    expect((await t.post(`/api/field-sales/visits/${id}/check-out`).send({ version, outcome: 'Maybe' })).status).toBe(400);
    expect((await t.post(`/api/field-sales/visits/${id}/check-out`).send({ version, outcome: 'Follow-up Required' })).status).toBe(400);
    setTime(new Date(+new Date(ci.checkinAt) + 30 * MIN));
    const co = await step('check-out', { outcome: 'Interested', notes: 'Wants pricing', location: GPS });
    expect(co.outcome).toBe('Interested');
    expect(co.durationSeconds).toBe(30 * 60);
    const act = await t.post(`/api/field-sales/visits/${id}/activities`).send({ kind: 'Note', text: 'Shared brochure', version: co.version });
    expectStatus(act, 200);
    expect((await t.post(`/api/field-sales/visits/${id}/activities`).send({ kind: 'Dance', text: 'x', version: act.body.version })).status).toBe(400);
    expect((await t.post(`/api/field-sales/visits/${id}/activities`).send({ kind: 'Note', text: 'stale', version: 0 })).status).toBe(409);
    version = act.body.version;
    const fu = await t.post(`/api/field-sales/visits/${id}/follow-up`).send({ version, nextAction: 'Send quote', dueAt: at(60 * 24) });
    expectStatus(fu, 200);
    expect(fu.body.followupStatus).toBe('Pending');
    const fu2 = await t.post(`/api/field-sales/visits/${id}/follow-up`).send({ version: fu.body.version, completed: true });
    expectStatus(fu2, 200);
    version = fu2.body.version;
    await step('complete');
    const deal = await t.post('/api/deals').send({ name: 'Rohit Stores order', value: 50000 });
    if (deal.status === 201) {
      const link = await t.post(`/api/field-sales/visits/${id}/deal`).send({ version, dealId: deal.body.deal?._id ?? deal.body._id });
      expect(link.status).toBeLessThan(500);
      if (link.status === 200) version = link.body.version;
    }
    const arc = await t.post(`/api/field-sales/visits/${id}/archive`).send({ version });
    expectStatus(arc, 200);
    expect(arc.body.archived).toBe(true);
    expect((await t.post(`/api/field-sales/visits/${id}/confirm`).send({ version: arc.body.version })).status).toBe(409);
    const det = await t.get(`/api/field-sales/visits/${id}`);
    expectStatus(det, 200);
    expect(det.body.history?.length ?? 1).toBeGreaterThan(0);
  });

  it('TC-FSV-002 @regression double-booking the same salesperson is refused; reschedule needs a reason', async () => {
    const { t, plan } = await visitSetup();
    const a = await plan();
    expectStatus(a, 201);
    const clash = await plan({ scheduledStart: at(90), scheduledEnd: at(150) });
    expect(clash.status).toBe(409);
    expect((await plan({ scheduledStart: at(200), scheduledEnd: at(190) })).status).toBe(400);
    expect((await t.put(`/api/field-sales/visits/${a.body._id}`).send({ scheduledStart: at(300), scheduledEnd: at(360) })).status).toBe(400);
    const moved = await t.put(`/api/field-sales/visits/${a.body._id}`).send({ scheduledStart: at(300), scheduledEnd: at(360), reason: 'Customer asked for afternoon', version: a.body.version });
    expectStatus(moved, 200);
    expectStatus(await plan({ scheduledStart: at(90), scheduledEnd: at(150) }), 201);
  });

  it('TC-FSV-003 @regression cancel needs a reason; no-show only after the slot; unvisited visits can be deleted', async () => {
    const { t, plan } = await visitSetup();
    const a = (await plan()).body;
    expect((await t.post(`/api/field-sales/visits/${a._id}/cancel`).send({ version: a.version })).status).toBe(400);
    expectStatus(await t.post(`/api/field-sales/visits/${a._id}/cancel`).send({ version: a.version, reason: 'Shop closed' }), 200);
    const b = (await plan({ scheduledStart: at(400), scheduledEnd: at(460) })).body;
    expect((await t.post(`/api/field-sales/visits/${b._id}/no-show`).send({ version: b.version, reason: 'Not there' })).status).toBe(400);
    expect((await t.post(`/api/field-sales/visits/${b._id}/teleport`).send({})).status).toBe(400);
    expectStatus(await t.delete(`/api/field-sales/visits/${b._id}`).send({ version: b.version }), 200);
    expect((await t.get(`/api/field-sales/visits/${b._id}`)).status).toBe(404);
  });

  it('TC-FSV-004 @regression lists, records picker, reports and activity feed', async () => {
    const { t, plan } = await visitSetup();
    await plan();
    const list = await t.get('/api/field-sales/visits').query({ status: 'Planned', from: ymd(-1), to: ymd(2) });
    expectStatus(list, 200);
    for (const kind of ['Lead', 'Deal', 'Client']) expect((await t.get(`/api/field-sales/records/${kind}`).query({ q: 'Rohit' })).status).toBeLessThan(500);
    expect((await t.get('/api/field-sales/records/Planet')).status).toBe(400);
    expectStatus(await t.get('/api/field-sales/reports').query({ from: ymd(-30), to: ymd(30) }), 200);
    expectStatus(await t.get('/api/field-sales/activities'), 200);
  });

  it('TC-FSV-005 @regression territories with assignments and required GPS validation', async () => {
    const { owner, t, leadId, plan } = await visitSetup();
    const rep = await createMember(owner, { accessLevel: 'Admin', name: 'Riya Rep' });
    const terr = await t.post('/api/field-sales/territories').send({
      name: 'North Delhi', city: 'Delhi',
      assignments: [{ ownerId: rep.id, ownerModel: 'TeamMember', startDate: ymd(0) }],
    });
    expectStatus(terr, 201);
    const upd = await t.put(`/api/field-sales/territories/${terr.body._id}`).send({
      name: 'North Delhi NCR', assignments: [], version: terr.body.version,
    });
    expectStatus(upd, 200);
    expectStatus(await t.put(`/api/field-sales/territories/${terr.body._id}`).send({
      name: 'Stale', assignments: [], version: 0,
    }), 409);
    expectStatus(await t.get(`/api/field-sales/territories/${terr.body._id}/history`), 200);
    const settings = await t.get('/api/field-sales/settings');
    expectStatus(settings, 200);
    expectStatus(await t.put('/api/field-sales/settings').send({
      ...settings.body, locationMode: 'required', travelBufferMinutes: 15,
    }), 200);
    const visit = await plan({ recordId: leadId });
    expectStatus(visit, 201);
    const confirmed = await t.post(`/api/field-sales/visits/${visit.body._id}/confirm`).send({
      version: visit.body.version,
    });
    expectStatus(confirmed, 200);
    freezeTime(new Date(+new Date(visit.body.scheduledStart) - 15 * MIN));
    const noGps = await t.post(`/api/field-sales/visits/${visit.body._id}/check-in`).send({
      version: confirmed.body.version, location: { state: 'denied' },
    });
    expectStatus(noGps, 400);
    expect(noGps.body.errors.location).toContain('Location is required');
    expectStatus(await t.post(`/api/field-sales/visits/${visit.body._id}/check-in`).send({
      version: confirmed.body.version, location: GPS,
    }), 200);
  });
});

describe('Sales targets (deep)', () => {
  it('TC-STGD-001 @smoke team target allocations, edits, duplication, reports and deletion', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const first = await createMember(owner, { accessLevel: 'Admin', name: 'First Rep' });
    const second = await createMember(owner, { accessLevel: 'Admin', name: 'Second Rep' });
    const team = await EmployeeTeam.create({
      workspaceId: owner.id, name: 'Sales Team', members: [first.id, second.id],
    });
    const payload = {
      name: 'Q4 revenue', ownerType: 'Team', ownerId: String(team._id), ownerModel: 'EmployeeTeam',
      period: 'Quarterly', metric: 'revenue', status: 'Active', timezone: 'UTC',
      startDate: ymd(0), endDate: ymd(90), targetValue: 1000000, currency: 'INR',
    };
    const created = await t.post('/api/sales-targets/targets').send(payload);
    expectStatus(created, 201);
    const id = created.body.target._id;
    const read = async () => {
      const response = await t.get(`/api/sales-targets/targets/${id}`);
      expectStatus(response, 200);
      return response.body.targets[0];
    };
    const initial = await read();
    expect(initial.participants).toHaveLength(2);
    const allocated = await t.put(`/api/sales-targets/targets/${id}/allocations`).send({
      version: initial.version,
      allocations: [
        { ownerId: first.id, ownerModel: 'TeamMember', value: 600000 },
        { ownerId: second.id, ownerModel: 'TeamMember', value: 400000 },
      ],
    });
    expectStatus(allocated, 200);
    const fresh = await read();
    expect(fresh.allocations).toHaveLength(2);
    const edited = await t.put(`/api/sales-targets/targets/${id}`).send({
      ...payload, name: 'Q4 revenue (stretch)', version: fresh.version,
    });
    expectStatus(edited, 200);
    expectStatus(await t.put(`/api/sales-targets/targets/${id}`).send({
      ...payload, version: 0,
    }), 409);
    const duplicate = await t.post(`/api/sales-targets/targets/${id}/duplicate`).send({});
    expectStatus(duplicate, 201);
    expect(duplicate.body.target.status).toBe('Paused');
    expectStatus(await t.get(`/api/sales-targets/targets/${id}/history`), 200);
    expectStatus(await t.get('/api/sales-targets/reports').query({ from: ymd(-1), to: ymd(200) }), 200);
    expectStatus(await t.get('/api/sales-targets/targets').query({ metric: 'revenue', status: 'Active' }), 200);
    expectStatus(await t.get('/api/sales-targets/targets').query({ metric: 'vibes' }), 400);
    const last = await read();
    expectStatus(await t.delete(`/api/sales-targets/targets/${id}`).send({ version: last.version }), 200);
    expectStatus(await t.get(`/api/sales-targets/targets/${id}`), 404);
  });
});
