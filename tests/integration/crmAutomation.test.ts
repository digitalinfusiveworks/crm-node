/**
 * CRM Automation & Engagement — workflow lifecycle, enrolment, idempotency, durable wait, permissions, unsubscribe.
 */
import AutomationCommLog from '../../src/models/AutomationCommLog';
import AutomationExecution from '../../src/models/AutomationExecution';
import AutomationSuppression from '../../src/models/AutomationSuppression';
import EmailOutbox from '../../src/models/EmailOutbox';
import Lead from '../../src/models/Lead';
import { flushAutomationEvents } from '../../src/services/automation/events';
import { processDueExecutions } from '../../src/services/automation/engine';
import { signUnsub } from '../../src/services/automation/rules';
import { api, as } from '../helpers/api';
import { createOwner, createMember, READ_ONLY } from '../helpers/factories';
import { leadPayload } from '../helpers/data';

async function setup() {
  const owner = await createOwner();
  const t = as(owner.token);
  const tpl = await t.post('/api/crm-automation/templates').send({ channel: 'email', name: 'Welcome', subject: 'Hi {{first_name|there}}', body: 'Thanks for your interest, {{first_name|there}}.' });
  expect(tpl.status).toBe(201);
  const wf = await t.post('/api/crm-automation/workflows').send({
    name: 'New lead welcome', trigger: { type: 'lead_created' },
    steps: [
      { id: 's1', type: 'email', title: 'Welcome', config: { templateId: tpl.body.template.id } },
      { id: 's2', type: 'wait', title: 'Wait', config: { amount: 1, unit: 'days' } },
      { id: 's3', type: 'add_tag', title: 'Tag', config: { tag: 'welcomed' } },
    ],
  });
  expect(wf.status).toBe(201);
  return { owner, t, tpl: tpl.body.template, wf: wf.body.workflow };
}

describe('CRM Automation', () => {
  it('activates a workflow, enrols a new lead once, emails once, waits durably, then resumes', async () => {
    const { owner, t, wf } = await setup();
    const act = await t.post(`/api/crm-automation/workflows/${wf.id}/activate`).send({});
    expect(act.status).toBe(200);
    expect(act.body.workflow.status).toBe('active');

    const lead = await t.post('/api/leads').send(leadPayload({ email: 'asha@example.com', name: 'Asha Rao' }));
    expect(lead.status).toBe(201);
    await flushAutomationEvents();

    expect(await AutomationExecution.countDocuments({ workspaceId: owner.id })).toBe(1);
    await processDueExecutions();
    const logs = await AutomationCommLog.find({ workspaceId: owner.id, direction: 'out' }).lean();
    expect(logs).toHaveLength(1);
    expect(['queued', 'sent']).toContain(logs[0].status);
    expect(await EmailOutbox.countDocuments({ emailType: 'automation.message' })).toBe(1);

    // Running again must not resend; the execution is waiting a day (survives restarts: it lives in Mongo).
    await processDueExecutions();
    expect(await EmailOutbox.countDocuments({ emailType: 'automation.message' })).toBe(1);
    const ex: any = await AutomationExecution.findOne({ workspaceId: owner.id }).lean();
    expect(ex.status).toBe('waiting');
    expect(+new Date(ex.nextRunAt)).toBeGreaterThan(Date.now() + 20 * 3600_000);

    // Time passes → resumes and completes, tagging the lead.
    await AutomationExecution.updateOne({ _id: ex._id }, { $set: { nextRunAt: new Date(Date.now() - 1000), resumeAt: new Date(Date.now() - 1000) } });
    await processDueExecutions();
    expect((await AutomationExecution.findById(ex._id).lean())?.status).toBe('completed');
    expect((await Lead.findById(lead.body.lead._id).lean())?.tags).toContain('welcomed');
  });

  it('does not enrol before activation, and a paused workflow takes no new leads', async () => {
    const { owner, t, wf } = await setup();
    await t.post('/api/leads').send(leadPayload({ email: 'a1@example.com' }));
    await flushAutomationEvents();
    expect(await AutomationExecution.countDocuments({ workspaceId: owner.id })).toBe(0);
    await t.post(`/api/crm-automation/workflows/${wf.id}/activate`).send({});
    await t.post(`/api/crm-automation/workflows/${wf.id}/pause`).send({});
    await t.post('/api/leads').send(leadPayload({ email: 'a2@example.com' }));
    await flushAutomationEvents();
    expect(await AutomationExecution.countDocuments({ workspaceId: owner.id })).toBe(0);
  });

  it('refuses to activate an invalid workflow with a per-step message', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const wf = await t.post('/api/crm-automation/workflows').send({ name: 'Broken', trigger: { type: 'lead_created' }, steps: [{ id: 's1', type: 'email', config: { templateId: null } }] });
    const act = await t.post(`/api/crm-automation/workflows/${wf.body.workflow.id}/activate`).send({});
    expect(act.status).toBe(422);
    expect(JSON.stringify(act.body)).toContain('s1');
  });

  it('suppressed email addresses are skipped, not sent', async () => {
    const { owner, t, wf } = await setup();
    await t.post(`/api/crm-automation/workflows/${wf.id}/activate`).send({});
    await AutomationSuppression.create({ workspaceId: owner.id, channel: 'email', address: 'stop@example.com', reason: 'unsubscribe', source: 'test' });
    await t.post('/api/leads').send(leadPayload({ email: 'stop@example.com' }));
    await flushAutomationEvents();
    await processDueExecutions();
    expect(await EmailOutbox.countDocuments({ emailType: 'automation.message' })).toBe(0);
    const log: any = await AutomationCommLog.findOne({ workspaceId: owner.id }).lean();
    expect(log?.status).toBe('skipped');
  });

  it('enforces permissions and tenant isolation', async () => {
    const { owner, wf } = await setup();
    const ro = await createMember(owner, { permissions: { crmAutomation: READ_ONLY } });
    const r = as(ro.token);
    expect((await r.get('/api/crm-automation/workflows')).status).toBe(200);
    expect((await r.post('/api/crm-automation/workflows').send({ name: 'x', trigger: { type: 'lead_created' }, steps: [] })).status).toBe(403);
    expect((await r.post(`/api/crm-automation/workflows/${wf.id}/activate`).send({})).status).toBe(403);
    const other = await createOwner();
    expect((await as(other.token).get(`/api/crm-automation/workflows/${wf.id}`)).status).toBe(404);
    expect((await as(other.token).get('/api/crm-automation/workflows')).body.items).toHaveLength(0);
  });

  it('unsubscribe link: GET only confirms; POST suppresses; a forged token is rejected', async () => {
    const owner = await createOwner();
    const token = signUnsub({ w: owner.id, e: 'z@example.com' }, process.env.JWT_SECRET || 'dev-secret');
    expect((await api().get(`/api/public/automation/unsubscribe?t=${encodeURIComponent(token)}`)).status).toBe(200);
    expect(await AutomationSuppression.countDocuments({ address: 'z@example.com' })).toBe(0);
    expect((await api().post(`/api/public/automation/unsubscribe?t=${encodeURIComponent(token)}`)).status).toBe(200);
    expect(await AutomationSuppression.countDocuments({ address: 'z@example.com' })).toBe(1);
    expect((await api().post('/api/public/automation/unsubscribe?t=abc.def')).status).toBe(400);
  });
});
