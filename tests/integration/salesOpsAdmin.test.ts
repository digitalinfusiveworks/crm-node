/**
 * Sales targets, field sales, client documents, brand assets, popup
 * forms (builder + public runtime), email notifications, superadmin staff and
 * email credits.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createMember, createSuperAdmin, FULL } from '../helpers/factories';

import EmployeeTeam from '../../src/models/EmployeeTeam';
import Notification from '../../src/models/Notification';
import Deal from '../../src/models/Deal';
import { FieldVisit, FieldSalesCoordination } from '../../src/models/FieldSales';
import { runFieldSalesReminders } from '../../src/jobs/fieldSalesReminders';
import { withFieldSalesWrite } from '../../src/services/fieldSalesCoordination';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';

const day = 864e5;
const targetPayload = (ownerId: string, o: Record<string, any> = {}) => ({
  name: 'Q4 revenue', ownerType: 'Individual', ownerId, ownerModel: 'User', period: 'Monthly', metric: 'revenue',
  startDate: new Date().toISOString().slice(0, 10), endDate: new Date(Date.now() + 30 * day).toISOString().slice(0, 10), targetValue: 100000, currency: 'INR', status: 'Active', ...o,
});

describe('Sales targets (/api/sales-targets)', () => {
  it('TC-STGT-001 @smoke owner creates a revenue target and sees it in the list', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/sales-targets/targets').send(targetPayload(owner.id));
    expectStatus(res, 201);
    const list = await as(owner.token).get('/api/sales-targets/targets');
    expect(list.body.total).toBe(1);
    expect(list.body.targets[0]).toMatchObject({ name: 'Q4 revenue', metric: 'revenue' });
  });

  it.each([
    ['missing period', { period: undefined }],
    ['invalid period', { period: 'Fortnightly' }],
    ['invalid metric', { metric: 'vibes' }],
  ])('TC-STGT-002 @regression target with %s is rejected with 400', async (_l, patch) => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/sales-targets/targets').send(targetPayload(owner.id, patch));
    expect(res.status).toBe(400);
  });

  it('TC-STGT-003 @regression retired Goals endpoints return 404', async () => {
    const owner = await createOwner();
    const client = as(owner.token);
    const path = '/api/sales-targets/goals';
    const item = path + '/507f1f77bcf86cd799439011';
    expect((await client.get(path)).status).toBe(404);
    expect((await client.post(path).send({})).status).toBe(404);
    expect((await client.get(item + '/history')).status).toBe(404);
    expect((await client.put(item).send({})).status).toBe(404);
    expect((await client.put(item + '/progress').send({})).status).toBe(404);
    expect((await client.put(item + '/milestones').send({})).status).toBe(404);
    expect((await client.delete(item)).status).toBe(404);
  });

  it('filters target overlap by the calendar dates shown in the target timezone', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    expectStatus(await t.post('/api/sales-targets/targets').send(targetPayload(owner.id, {
      name: 'Starts tomorrow in IST', startDate: '2026-11-18', endDate: '2026-11-20', timezone: 'Asia/Kolkata',
    })), 201);
    expectStatus(await t.post('/api/sales-targets/targets').send(targetPayload(owner.id, {
      name: 'Starts today in IST', startDate: '2026-11-17', endDate: '2026-11-17', timezone: 'Asia/Kolkata',
    })), 201);
    const response = await t.get('/api/sales-targets/reports').query({ to: '2026-11-17' });
    expectStatus(response, 200);
    expect(response.body.targets.map((target: any) => target.name)).toEqual(['Starts today in IST']);
  });

  it('counts incoming open deals without expected dates in the conversion denominator', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    for (const stage of ['lead', 'won'] as const) {
      await Deal.create({ workspaceId: owner.id, ownerId: owner.id, ownerModel: 'User',
        company: 'CRM', dealName: 'Incoming deal', stage, value: '100',
        activity: stage === 'won' ? [{ type: 'won', at: now, text: 'Marked as Won' }] : [],
      });
    }
    expectStatus(await t.post('/api/sales-targets/targets').send(targetPayload(owner.id, {
      metric: 'incoming_conversion_rate', targetValue: 60, minimumDeals: 2, timezone: 'UTC',
      startDate: today, endDate: today,
    })), 201);
    const result = await t.get('/api/sales-targets/targets');
    expectStatus(result, 200);
    expect(result.body.targets[0].metrics).toMatchObject({ actual: 50, sampleSize: 2, sampleMet: true });
  });

  it('notifies allocated employees when a group target becomes visible', async () => {
    const owner = await createOwner();
    const first = await createMember(owner, { permissions: { salesTargets: FULL } });
    const second = await createMember(owner, { permissions: { salesTargets: FULL } });
    const team = await EmployeeTeam.create({ workspaceId: owner.id, name: 'Sales Team', members: [first.id, second.id] });
    const t = as(owner.token);
    const n = { workspaceId: owner.id };
    const created = await t.post('/api/sales-targets/targets').send(targetPayload(String(team._id), {
      ownerType: 'Team', ownerModel: 'EmployeeTeam',
    }));
    expectStatus(created, 201);
    expect(await Notification.countDocuments({ ...n, title: 'Sales target assigned' })).toBe(1);
    const id = created.body.target._id;
    expectStatus(await t.put(`/api/sales-targets/targets/${id}/allocations`).send({
      version: 1, allocations: [{ ownerId: first.id, ownerModel: 'TeamMember', value: 2000 }],
    }), 200);
    expect(await Notification.countDocuments({ ...n, title: 'Sales target allocation updated', recipientIds: first.id })).toBe(1);
    expect(await Notification.countDocuments({ ...n, title: 'Sales target allocation updated', recipientIds: second.id })).toBe(0);
  });

  it('TC-STGT-004 @regression a non-JSON-object body is refused with 400', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/sales-targets/targets').set('Content-Type', 'application/json').send('[1,2]');
    expect(res.status).toBe(400);
  });

  it('TC-STGT-005 @regression a member without salesTargets access gets 403', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    expect((await as(m.token).get('/api/sales-targets/targets')).status).toBe(403);
    expect((await as(m.token).post('/api/sales-targets/targets').send(targetPayload(owner.id))).status).toBe(403);
  });
});

describe('Field sales (/api/field-sales)', () => {
  it('TC-FSALE-001 @smoke owner reads options, settings and territories', async () => {
    const owner = await createOwner();
    const opt = await as(owner.token).get('/api/field-sales/options');
    expectStatus(opt, 200);
    expect(opt.body.crmPermissions).toEqual({ Lead: true, Deal: true, Client: true });
    expectStatus(await as(owner.token).get('/api/field-sales/settings'), 200);
    expect((await as(owner.token).get('/api/field-sales/territories')).body).toEqual([]);
  });

  it('TC-FSALE-002 @regression territory without a valid payload is rejected with 400', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/field-sales/territories').send({});
    expect(res.status).toBe(400);
  });

  it('TC-FSALE-003 @regression a member without fieldSales access gets 403', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    expect((await as(m.token).get('/api/field-sales/territories')).status).toBe(403);
  });

  it('schedules an unconverted deal for an employee, isolates My Visits, and respects reassignment', async () => {
    const owner = await createOwner();
    const first = await createMember(owner, { permissions: { fieldSales: FULL } });
    const second = await createMember(owner, { permissions: { fieldSales: FULL } });
    const deal = await Deal.create({ workspaceId: owner.id, ownerId: owner.id, ownerModel: 'User',
      company: 'Prospect Ltd', dealName: 'First meeting', stage: 'qual' });
    const apiRoot = '/api/field-sales';
    const manager = as(owner.token);
    const lookup = await manager.get(`${apiRoot}/records/Deal`).query({ recordId: String(deal._id), page: 1 });
    expectStatus(lookup, 200);
    expect(lookup.body.rows).toEqual([expect.objectContaining({ id: String(deal._id), name: 'First meeting', stage: 'qual' })]);
    const start = Math.ceil((Date.now() + day) / 60000) * 60000;
    const created = await manager.post(`${apiRoot}/visits`).send({
      recordModel: 'Deal', recordId: String(deal._id), ownerModel: 'TeamMember', ownerId: first.id,
      scheduledStart: new Date(start), scheduledEnd: new Date(start + 3600000), purpose: 'First meeting', address: 'Noida',
    });
    expectStatus(created, 201);
    const id = created.body._id;
    const myVisits = async (token: string) => {
      const response = await as(token).get(`${apiRoot}/visits`).query({ mine: true, upcoming: true });
      expectStatus(response, 200);
      return response.body.rows;
    };
    expect(await myVisits(first.token)).toEqual([expect.objectContaining({ _id: id, recordModel: 'Deal' })]);
    expect(await myVisits(second.token)).toEqual([]);
    expectStatus(await as(second.token).get(`${apiRoot}/visits/${id}`), 404);
    expect(await Notification.exists({ recipientIds: first.id, link: `/dashboard/field-sales?openId=${id}` })).toBeTruthy();
    expectStatus(await manager.put(`${apiRoot}/visits/${id}`).send({
      ownerId: second.id, ownerModel: 'TeamMember', reason: 'Reassigned', version: created.body.version,
    }), 200);
    expect(await myVisits(first.token)).toEqual([]);
    expect(await myVisits(second.token)).toEqual([expect.objectContaining({ _id: id })]);
    expectStatus(await as(second.token).get(`${apiRoot}/visits/${id}`), 200);

    const current = await manager.get(`${apiRoot}/visits/${id}`);
    const cancel = await manager.post(`${apiRoot}/visits/${id}/cancel`).send({ version: current.body.version, reason: 'Meeting cancelled' });
    expectStatus(cancel, 200);
    expectStatus(await manager.post(`${apiRoot}/visits/${id}/archive`).send({ version: cancel.body.version }), 200);
    const activeReport = await manager.get(`${apiRoot}/reports`);
    const archivedReport = await manager.get(`${apiRoot}/reports`).query({ archived: true });
    expectStatus(activeReport, 200);
    expectStatus(archivedReport, 200);
    expect(activeReport.body.total).toBe(0);
    expect(archivedReport.body.total).toBe(1);
  });

  it('blocks inaccessible assignments and only allows the assigned employee to check in when the window opens', async () => {
    const owner = await createOwner();
    const employee = await createMember(owner, { permissions: { fieldSales: FULL } });
    const inaccessible = await createMember(owner, {});
    const deal = await Deal.create({ workspaceId: owner.id, ownerId: owner.id, ownerModel: 'User',
      company: 'Prospect', dealName: 'Demo', stage: 'qual' });
    const manager = as(owner.token);
    const self = as(employee.token);
    const root = '/api/field-sales';
    const start = Math.ceil((Date.now() + day) / 60000) * 60000;
    const request = { recordModel: 'Deal', recordId: String(deal._id), ownerModel: 'TeamMember',
      scheduledStart: new Date(start), scheduledEnd: new Date(start + 3600000), purpose: 'Demo', address: 'Noida' };
    const options = await manager.get(`${root}/options`);
    expect(options.body.people).toContainEqual(expect.objectContaining({ id: inaccessible.id, canReadFieldSales: false }));
    const rejected = await manager.post(`${root}/visits`).send({ ...request, ownerId: inaccessible.id });
    expectStatus(rejected, 400);
    expect(rejected.body.errors.ownerId).toMatch(/read access/);
    const created = await manager.post(`${root}/visits`).send({ ...request, ownerId: employee.id });
    expectStatus(created, 201);
    const path = `${root}/visits/${created.body._id}`;
    const confirmed = await manager.post(`${path}/confirm`).send({ version: created.body.version });
    expectStatus(confirmed, 200);
    expectStatus(await manager.post(`${path}/check-in`).send({ version: confirmed.body.version }), 403);
    const early = await self.post(`${path}/check-in`).send({ version: confirmed.body.version });
    expectStatus(early, 409);
    expect(early.body.errors.status).toMatch(/15 minutes/);
    await FieldVisit.updateOne({ _id: created.body._id }, { $set: { scheduledStart: new Date(Date.now() + 300000) } });
    const checkedIn = await self.post(`${path}/check-in`).send({ version: confirmed.body.version });
    expectStatus(checkedIn, 200);
    expectStatus(await manager.post(`${path}/check-out`).send({ version: checkedIn.body.version, outcome: 'Interested' }), 403);
  });

  it('keeps unfinished visits visible, stops archived reminders, and counts completed deal visits once', async () => {
    const owner = await createOwner();
    const employee = await createMember(owner, { permissions: { fieldSales: FULL } });
    const deal = await Deal.create({ workspaceId: owner.id, ownerId: owner.id, ownerModel: 'User',
      company: 'Prospect', dealName: 'Demo', stage: 'won', value: 'INR 5000' });
    const start = Math.floor((Date.now() - day) / 60000) * 60000;
    const common = { workspaceId: owner.id, ownerId: employee.id, ownerModel: 'TeamMember' as const,
      recordModel: 'Deal' as const, recordId: deal._id, customerName: 'Prospect',
      scheduledStart: new Date(start), scheduledEnd: new Date(start + 3600000), purpose: 'Demo',
      followupStatus: 'Pending' as const, nextFollowupAt: new Date(start),
      activities: [{ kind: 'Meeting', text: 'Test', at: new Date(start) }] };
    const [unfinished, complete, duplicate, archived] = await FieldVisit.create([
      { ...common, visitNumber: 'FV-test-1', status: 'Checked Out' },
      { ...common, visitNumber: 'FV-test-2', status: 'Completed' },
      { ...common, visitNumber: 'FV-test-3', status: 'Completed', originatingDealId: deal._id },
      { ...common, visitNumber: 'FV-test-4', status: 'Completed', archived: true },
    ]);
    const manager = as(owner.token), root = '/api/field-sales';
    const queue = await as(employee.token).get(`${root}/visits`).query({ mine: true, upcoming: true });
    expectStatus(queue, 200);
    expect(queue.body.rows.map((visit: any) => visit._id)).toEqual([String(unfinished._id)]);
    const report = await manager.get(`${root}/reports`);
    expectStatus(report, 200);
    expect(report.body).toMatchObject({ linkedDeals: 1, dealsWon: 1, wonByCurrency: { INR: 5000 } });
    const activities = await manager.get(`${root}/activities`);
    expectStatus(activities, 200);
    expect(activities.body.rows.map((row: any) => row.visitId).sort()).toEqual(
      [unfinished, complete, duplicate].map(visit => String(visit._id)).sort(),
    );
    await runFieldSalesReminders();
    expect(await Notification.exists({ recipientIds: employee.id, link: `/dashboard/field-sales?openId=${unfinished._id}`,
      'meta.event': 'field_visit.followup_due' })).toBeTruthy();
    expect(await Notification.exists({ 'meta.entityId': String(archived._id), 'meta.event': 'field_visit.followup_due' })).toBeNull();
  });

  it('can reassign a late visit at the existing time and sends different links to the two employees', async () => {
    const owner = await createOwner();
    const first = await createMember(owner, { permissions: { fieldSales: FULL } });
    const second = await createMember(owner, { permissions: { fieldSales: FULL } });
    const deal = await Deal.create({ workspaceId: owner.id, ownerId: owner.id, ownerModel: 'User',
      company: 'Prospect', dealName: 'Demo' });
    const start = Math.floor((Date.now() - 3600000) / 60000) * 60000;
    const visit = await FieldVisit.create({ workspaceId: owner.id, visitNumber: 'FV-late',
      ownerId: first.id, ownerModel: 'TeamMember', recordModel: 'Deal', recordId: deal._id,
      scheduledStart: new Date(start), scheduledEnd: new Date(start + 3600000), purpose: 'Demo', address: 'Noida',
    });
    const path = `/api/field-sales/visits/${visit._id}`;
    const updated = await as(owner.token).put(path).send({
      ownerId: second.id, ownerModel: 'TeamMember', reason: 'New representative', version: visit.version,
    });
    expectStatus(updated, 200);
    expect(updated.body.scheduledStart).toBe(new Date(start).toISOString());
    expect(updated.body.scheduledEnd).toBe(new Date(start + 3600000).toISOString());
    expect(await Notification.exists({ recipientIds: second.id, title: 'Visit assigned',
      link: `/dashboard/field-sales?openId=${visit._id}` })).toBeTruthy();
    expect(await Notification.exists({ recipientIds: first.id, title: 'Visit reassigned',
      link: '/dashboard/field-sales' })).toBeTruthy();
  });

  (process.platform === 'linux' ? it : it.skip)('retains a live worker lock and reclaims it after that worker exits', async () => {
    const owner = await createOwner();
    const identity = await withFieldSalesWrite(owner.id,
      () => FieldSalesCoordination.findOne({ workspaceId: owner.id }).lean().exec(),
    );
    expect(identity?.workerScope).toBeTruthy();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      const pid = child.pid!;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const start = stat.slice(stat.lastIndexOf(')')+1).trim().split(/\s+/)[19];
      await FieldSalesCoordination.updateOne({ workspaceId: owner.id }, { $set: {
        workerScope: identity!.workerScope, processId: pid, processStart: start, token: 'child-lock',
      } });
      await expect(withFieldSalesWrite(owner.id, async () => 'written')).rejects.toMatchObject({ status: 409 });
      child.kill();
      await exited;
      await expect(withFieldSalesWrite(owner.id, async () => 'written')).resolves.toBe('written');
      expect((await FieldSalesCoordination.findOne({ workspaceId: owner.id }).lean())?.token).toBeNull();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  });
});

describe('Client documents (/api/client-documents)', () => {
  it('TC-CDOC-001 @smoke owner sees an empty list and zeroed summary', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/client-documents')).body.pagination.total).toBe(0);
    const s = await as(owner.token).get('/api/client-documents/summary');
    expect(s.body.summary).toEqual({ All: 0, Draft: 0, Sent: 0, Signed: 0, Expired: 0, Renewing: 0 });
  });

  it('TC-CDOC-002 @regression create requires an Idempotency-Key header', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/client-documents').send({});
    expect(res.status).toBe(400);
    expect(res.body.fieldErrors).toHaveProperty('Idempotency-Key');
    expect(res.body.requestId).toBeTruthy();
  });

  it('TC-CDOC-003 @regression a member without contractsProposals access gets 403', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    expect((await as(m.token).get('/api/client-documents')).status).toBe(403);
  });
});

describe('Brand assets (/api/brand-assets)', () => {
  it('TC-BRAND-001 @smoke owner lists kits and clients', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/brand-assets/kits')).body).toMatchObject({ items: [], total: 0 });
    expectStatus(await as(owner.token).get('/api/brand-assets/clients'), 200);
  });

  it('TC-BRAND-002 @regression creating a kit without a name is a 400 VALIDATION_ERROR', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/brand-assets/kits').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('TC-BRAND-003 @regression a member without brandAssets access gets 403 FORBIDDEN', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    const res = await as(m.token).get('/api/brand-assets/kits');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });
});

describe('Popup forms (/api/popup-forms + public runtime)', () => {
  it('TC-POPUP-001 @smoke owner creates a draft popup; it appears in the list with status counts', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/popup-forms').send({ name: 'Newsletter', type: 'newsletter' });
    expectStatus(res, 201);
    expect(res.body.popup).toMatchObject({ name: 'Newsletter', type: 'newsletter', status: 'draft' });
    expect(res.body.popup.slug).toMatch(/^newsletter-/);
    const list = await as(owner.token).get('/api/popup-forms');
    expect(list.body.statusCounts.draft).toBe(1);
  });

  it('TC-POPUP-002 @regression an empty body creates an "Untitled popup" of type custom', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/popup-forms').send({});
    expectStatus(res, 201);
    expect(res.body.popup).toMatchObject({ name: 'Untitled popup', type: 'custom' });
  });

  it('TC-POPUP-003 @regression settings expose a public key that the public config endpoint accepts', async () => {
    const owner = await createOwner();
    const s = await as(owner.token).get('/api/popup-forms/settings');
    expect(s.body.publicKey).toMatch(/^pk_/);
    expect((await api().get('/api/public/popup-forms/config').query({ key: s.body.publicKey })).status).toBe(200);
    expect((await api().get('/api/public/popup-forms/config').query({ key: 'pk_nope' })).status).toBe(404);
  });

  it('TC-POPUP-004 @regression the popup runtime script is public', async () => {
    const res = await api().get('/api/public/popup-forms/popup.js');
    expect(res.status).toBe(200);
  });

  it('TC-POPUP-005 @regression members without access get 403; audit log is owner/admin only', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, {});
    expect((await as(m.token).get('/api/popup-forms')).status).toBe(403);
    expect((await as(m.token).get('/api/popup-forms/audit-log')).body.message).toMatch(/owner or admin/i);
    expectStatus(await as(owner.token).get('/api/popup-forms/audit-log'), 200);
  });
});

describe('Email notifications (/api/email-notifications)', () => {
  it('TC-ENOTIF-001 @smoke owner reads settings, templates, credits and logs', async () => {
    const owner = await createOwner();
    const s = await as(owner.token).get('/api/email-notifications/settings');
    expectStatus(s, 200);
    expect(s.body.channels.map((c: any) => c.key)).toEqual(['email']);
    const t = await as(owner.token).get('/api/email-notifications/templates');
    expect(t.body.templates.map((x: any) => x.emailType)).toContain('lead.assigned');
    const c = await as(owner.token).get('/api/email-notifications/credits');
    expect(c.body.credits).toMatchObject({ planCredits: 500, usedCredits: 0 });
    expect((await as(owner.token).get('/api/email-notifications/logs')).body).toMatchObject({ total: 0, logs: [] });
  });

  it('TC-ENOTIF-002 @regression settings update validates the body shape', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).put('/api/email-notifications/settings').send({});
    expect(res.status).toBe(400);
  });

  it('TC-ENOTIF-003 @regression template detail, preview and unknown type', async () => {
    const owner = await createOwner();
    expectStatus(await as(owner.token).get('/api/email-notifications/templates/lead.assigned'), 200);
    const p = await as(owner.token).post('/api/email-notifications/templates/lead.assigned/preview').send({});
    expectStatus(p, 200);
    expect(p.body.preview.subject).toBeTruthy();
    expect(p.body.preview.html).toContain('<div');
    expect((await as(owner.token).get('/api/email-notifications/templates/nope.type')).status).toBe(404);
  });

  it('TC-ENOTIF-004 @regression Admin-access members can use email notifications like the owner', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    for (const p of ['/settings', '/templates', '/credits', '/credits/ledger', '/logs']) {
      expectStatus(await as(admin.token).get('/api/email-notifications' + p), 200);
    }
  });

  it('TC-ENOTIF-005 @regression other members still get 403 on email notifications', async () => {
    const owner = await createOwner();
    for (const accessLevel of ['Manager', 'Executive'] as const) {
      const member = await createMember(owner, { accessLevel });
      for (const p of ['/settings', '/templates', '/credits', '/logs']) {
        expect((await as(member.token).get('/api/email-notifications' + p)).status).toBe(403);
      }
      expect((await as(member.token).put('/api/email-notifications/settings').send({})).status).toBe(403);
    }
  });
});

describe('SuperAdmin staff & email credits', () => {
  it('TC-STAFF-001 @smoke superadmin creates a staff account and lists it', async () => {
    const sa = await createSuperAdmin();
    expectStatus(await as(sa.token).get('/api/superadmin/staff/meta'), 200);
    const res = await as(sa.token).post('/api/superadmin/staff').send({ name: 'Sam Staff', email: 'sam.staff@example.test', password: 'Passw0rd!123Abc', type: 'staff', permissions: [] });
    expectStatus(res, 201);
    expect(JSON.stringify(res.body)).not.toMatch(/password/i);
    const list = await as(sa.token).get('/api/superadmin/staff');
    expect(list.body.staff.map((s: any) => s.email)).toContain('sam.staff@example.test');
  });

  it('TC-STAFF-002 @regression staff creation validates input; owners are refused', async () => {
    const sa = await createSuperAdmin();
    expect((await as(sa.token).post('/api/superadmin/staff').send({})).status).toBe(400);
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/superadmin/staff')).status).toBe(403);
  });

  it('TC-ECRED-001 @smoke superadmin adjusts a workspace\'s email credits', async () => {
    const sa = await createSuperAdmin();
    const owner = await createOwner();
    const res = await as(sa.token).post(`/api/superadmin/email-credits/${owner.id}/adjust`).send({ amount: 100, reason: 'Goodwill top-up' });
    expectStatus(res, 200);
    expect(res.body.credits).toMatchObject({ purchasedCredits: 100, totalCredits: 600 });
    const mine = await as(owner.token).get('/api/email-notifications/credits');
    expect(mine.body.credits.totalCredits).toBe(600);
  });

  it('TC-ECRED-002 @regression non-integer adjustments are 400; owners are refused', async () => {
    const sa = await createSuperAdmin();
    const owner = await createOwner();
    expect((await as(sa.token).post(`/api/superadmin/email-credits/${owner.id}/adjust`).send({ amount: 'x' })).status).toBe(400);
    expect((await as(owner.token).post(`/api/superadmin/email-credits/${owner.id}/adjust`).send({ amount: 5, reason: 'x' })).status).toBe(403);
  });
});
