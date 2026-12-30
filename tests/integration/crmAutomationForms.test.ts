/**
 * CRM Automation — one workflow per form / appointment form, and workflow-name handling.
 */
import AutomationExecution from '../../src/models/AutomationExecution';
import Lead from '../../src/models/Lead';
import { flushAutomationEvents } from '../../src/services/automation/events';
import { api, as } from '../helpers/api';
import { createOwner } from '../helpers/factories';

const FIELDS = [
  { id: 'f_name', type: 'text', label: 'Full name', required: true },
  { id: 'f_email', type: 'email', label: 'Email', required: true },
];
const publishedForm = async (token: string, name: string) => {
  const form = (await as(token).post('/api/forms').send({ name, title: name, fields: FIELDS })).body.form;
  await as(token).patch(`/api/forms/${form._id}/publish`).expect(200);
  return form;
};
const NOTE = { id: 's1', type: 'add_note', title: 'Note', config: { text: 'hello' } };

describe('Workflow names', () => {
  it('numbers the placeholder name instead of failing, so "Create workflow" works repeatedly', async () => {
    const t = as((await createOwner()).token);
    const mk = () => t.post('/api/crm-automation/workflows').send({ name: 'Untitled workflow', trigger: { type: 'lead_created' }, steps: [] });
    const a = await mk(); const b = await mk(); const c = await mk();
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    expect([a.body.workflow.name, b.body.workflow.name, c.body.workflow.name]).toEqual(['Untitled workflow', 'Untitled workflow (2)', 'Untitled workflow (3)']);
  });

  it('a typed name that is taken is refused with a field and a free suggestion; archived names can be reused', async () => {
    const t = as((await createOwner()).token);
    const first = await t.post('/api/crm-automation/workflows').send({ name: 'Pricing page leads', trigger: { type: 'lead_created' }, steps: [] });
    const dup = await t.post('/api/crm-automation/workflows').send({ name: '  pricing PAGE leads ', trigger: { type: 'lead_created' }, steps: [] });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ code: 'DUPLICATE_NAME', field: 'name', suggestedName: 'pricing PAGE leads (2)' });
    // rename onto an existing name is refused the same way
    const other = await t.post('/api/crm-automation/workflows').send({ name: 'Other', trigger: { type: 'lead_created' }, steps: [] });
    const ren = await t.put(`/api/crm-automation/workflows/${other.body.workflow.id}`).send({ name: 'Pricing page leads' });
    expect(ren.status).toBe(409); expect(ren.body.suggestedName).toBe('Pricing page leads (2)');
    // renaming to its own name is fine; after archiving, the name is free again
    expect((await t.put(`/api/crm-automation/workflows/${first.body.workflow.id}`).send({ name: 'Pricing page leads' })).status).toBe(200);
    await t.post(`/api/crm-automation/workflows/${first.body.workflow.id}/archive`).send({}).expect(200);
    expect((await t.post('/api/crm-automation/workflows').send({ name: 'Pricing page leads', trigger: { type: 'lead_created' }, steps: [] })).status).toBe(201);
  });

  it('two workspaces can use the same name', async () => {
    const a = as((await createOwner()).token); const b = as((await createOwner()).token);
    const body = { name: 'Welcome', trigger: { type: 'lead_created' }, steps: [] };
    expect((await a.post('/api/crm-automation/workflows').send(body)).status).toBe(201);
    expect((await b.post('/api/crm-automation/workflows').send(body)).status).toBe(201);
  });
});

describe('Per-form workflows', () => {
  it('a lead from form A enrols only the workflow targeting form A (and an "any form" workflow)', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const formA = await publishedForm(owner.token, 'Pricing enquiry');
    const formB = await publishedForm(owner.token, 'Careers');

    const mk = async (name: string, originIds: string[]) => {
      const wf = (await t.post('/api/crm-automation/workflows').send({ name, trigger: { type: 'form_submitted', filters: { originIds } }, steps: [NOTE] })).body.workflow;
      await t.post(`/api/crm-automation/workflows/${wf.id}/activate`).send({}).expect(200);
      return wf;
    };
    const wA = await mk('Pricing enquiry flow', [formA._id]);
    const wB = await mk('Careers flow', [formB._id]);
    const wAny = await mk('Every form', []);

    await api().post(`/api/public/forms/${formA._id}/submit`).send({ data: { f_name: 'Ravi', f_email: 'ravi@x.test' } }).expect(201);
    const sub = (await t.get(`/api/forms/submissions?formId=${formA._id}`)).body.submissions[0];
    const conv = await t.post(`/api/forms/submissions/${sub._id}/convert-to-lead`).send({});
    expect(conv.status).toBe(201);
    await flushAutomationEvents();

    const lead: any = await Lead.findById(conv.body.lead._id).lean();
    expect(lead.origin).toMatchObject({ kind: 'form', name: 'Pricing enquiry' });
    expect(String(lead.origin.refId)).toBe(formA._id);

    const ran = (await AutomationExecution.find({ workspaceId: owner.id }).lean()).map((e: any) => String(e.workflowId)).sort();
    expect(ran).toEqual([wA.id, wAny.id].sort());
    expect(ran).not.toContain(wB.id);
  });

  it('options lists the workspace\'s forms, appointment forms, popups and people for the builder', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    await publishedForm(owner.token, 'Contact us');
    const res = await t.get('/api/crm-automation/options');
    expect(res.status).toBe(200);
    expect(res.body.origins.form.map((f: any) => f.name)).toEqual(['Contact us']);
    expect(res.body.origins.appointment).toEqual([]); expect(res.body.origins.popup).toEqual([]);
    expect(res.body.members[0].id).toBe(owner.id);
    // another workspace sees none of it
    const other = await as((await createOwner()).token).get('/api/crm-automation/options');
    expect(other.body.origins.form).toEqual([]);
  });

  it('new steps run: assign_owner assigns the lead, notify_user notifies, wait_until waits for the clock', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const wf = (await t.post('/api/crm-automation/workflows').send({
      name: 'Route', trigger: { type: 'lead_created' },
      steps: [
        { id: 's1', type: 'assign_owner', title: 'Assign', config: { memberId: owner.id } },
        { id: 's2', type: 'notify_user', title: 'Ping', config: { memberId: owner.id, message: 'Look at {{first_name}}' } },
        { id: 's3', type: 'wait_until', title: 'Morning', config: { hour: 10, minute: 0 } },
        { id: 's4', type: 'add_tag', title: 'Tag', config: { tag: 'routed' } },
      ],
    })).body.workflow;
    const act = await t.post(`/api/crm-automation/workflows/${wf.id}/activate`).send({});
    expect(act.status).toBe(200);
    const lead = await t.post('/api/leads').send({ name: 'Meera Nair', email: 'meera@x.test', phone: '9876543210', countryIso: 'IN', source: 'Contact Form' });
    expect(lead.status).toBe(201);
    await flushAutomationEvents();
    const { processDueExecutions } = await import('../../src/services/automation/engine');
    await processDueExecutions();
    const ex: any = await AutomationExecution.findOne({ workspaceId: owner.id }).lean();
    expect(ex.status).toBe('waiting');
    expect(+new Date(ex.nextRunAt)).toBeGreaterThan(Date.now());
    expect(+new Date(ex.nextRunAt)).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000 + 1000);
    const saved: any = await Lead.findById(lead.body.lead?._id ?? lead.body._id).lean();
    expect(String(saved.assignedToId)).toBe(owner.id);
  });
});
