/**
 * CRM Automation — ready-made recipes and starter templates, end to end through the API.
 */
import AutomationCommLog from '../../src/models/AutomationCommLog';
import AutomationExecution from '../../src/models/AutomationExecution';
import AutomationTemplate from '../../src/models/AutomationTemplate';
import EmailOutbox from '../../src/models/EmailOutbox';
import { flushAutomationEvents } from '../../src/services/automation/events';
import { processDueExecutions } from '../../src/services/automation/engine';
import { RECIPES } from '../../src/services/automation/recipes';
import { STARTER_TEMPLATES } from '../../src/services/automation/starterTemplates';
import { as } from '../helpers/api';
import { createMember, createOwner, READ_ONLY } from '../helpers/factories';
import { leadPayload } from '../helpers/data';

const B = '/api/crm-automation';
const publishedForm = async (token: string, name: string) => {
  const form = (await as(token).post('/api/forms').send({ name, title: name, fields: [{ id: 'f_name', type: 'text', label: 'Full name', required: true }, { id: 'f_email', type: 'email', label: 'Email', required: true }] })).body.form;
  await as(token).patch(`/api/forms/${form._id}/publish`).expect(200);
  return form;
};

describe('TC-AUTO-RECIPE-001 meta', () => {
  it('lists every recipe with the details the gallery needs, grouped by category', async () => {
    const t = as((await createOwner()).token);
    const m = (await t.get(`${B}/meta`)).body;
    expect(m.recipes).toHaveLength(RECIPES.length);
    expect(m.recipeCategories.map((c: any) => c.key)).toEqual(expect.arrayContaining(['Forms & bookings', 'New leads', 'Deals']));
    const quote = m.recipes.find((r: any) => r.key === 'form_quote_request');
    expect(quote).toMatchObject({ category: 'Forms & bookings', trigger: 'form_submitted', setup: ['form'], supportsWhatsApp: false });
    expect(quote.templates.length).toBeGreaterThan(0);
  });
});

describe('TC-AUTO-RECIPE-002 using a recipe', () => {
  it('every recipe produces a draft that is ready to activate, and can be activated', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    for (const r of RECIPES) {
      const res = await t.post(`${B}/recipes/${r.key}/use`).send({});
      expect({ key: r.key, status: res.status, issues: res.body.issues }).toEqual({ key: r.key, status: 201, issues: [] });
      expect(res.body.ready).toBe(true);
      const act = await t.post(`${B}/workflows/${res.body.workflow.id}/activate`).send({});
      expect({ key: r.key, status: act.status, body: act.status === 200 ? 'ok' : act.body }).toEqual({ key: r.key, status: 200, body: 'ok' });
    }
  }, 120_000);

  it('copies the starter templates once and reuses them, so templates are never duplicated', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const a = (await t.post(`${B}/recipes/new_lead_engagement/use`).send({})).body.workflow;
    const emailId = (w: any) => w.steps.filter((s: any) => s.type === 'email').map((s: any) => s.config.templateId);
    const before = await AutomationTemplate.countDocuments({ workspaceId: owner.id });
    expect(before).toBeGreaterThan(0);
    const b = (await t.post(`${B}/recipes/new_lead_engagement/use`).send({})).body.workflow;
    expect(emailId(b)).toEqual(emailId(a));
    expect(await AutomationTemplate.countDocuments({ workspaceId: owner.id })).toBe(before);
    expect(b.name).toBe('New Lead Engagement (2)');
    const t1: any = await AutomationTemplate.findById(emailId(a)[0]).lean();
    expect(t1).toMatchObject({ channel: 'email', starterKey: 'welcome_new_lead', archived: false });
  });

  it('leaves a template the person has edited alone, and replaces one they archived', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const first = (await t.post(`${B}/recipes/form_contact_acknowledge/use`).send({})).body.workflow;
    const tplId = first.steps[0].config.templateId;
    await t.put(`${B}/templates/${tplId}`).send({ subject: 'My own subject for {{first_name|you}}', body: 'My own words.' }).expect(200);
    const second = (await t.post(`${B}/recipes/form_contact_acknowledge/use`).send({})).body.workflow;
    expect(second.steps[0].config.templateId).toBe(tplId);
    expect((await AutomationTemplate.findById(tplId).lean())?.subject).toBe('My own subject for {{first_name|you}}');
    // archive the only workflows using it, then the template: the next use gets a fresh copy
    for (const w of [first, second]) await t.post(`${B}/workflows/${w.id}/archive`).send({}).expect(200);
    await t.post(`${B}/templates/${tplId}/archive`).send({}).expect(200);
    const third = (await t.post(`${B}/recipes/form_contact_acknowledge/use`).send({})).body.workflow;
    expect(third.steps[0].config.templateId).not.toBe(tplId);
  });

  it('applies the chosen forms, name and lead sources', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const form = await publishedForm(owner.token, 'Pricing enquiry');
    const r = await t.post(`${B}/recipes/website_form_welcome/use`).send({ name: 'Pricing enquiry — welcome', originIds: [form._id] });
    expect(r.status).toBe(201);
    expect(r.body.workflow.name).toBe('Pricing enquiry — welcome');
    expect(r.body.workflow.trigger.filters.originIds).toEqual([form._id]);
    expect(r.body.ready).toBe(true);
    const ads = await t.post(`${B}/recipes/ads_lead_fast_response/use`).send({ sources: ['Google Ads'] });
    expect(ads.body.workflow.trigger.filters.sources).toEqual(['Google Ads']);
    const adsDefault = await t.post(`${B}/recipes/ads_lead_fast_response/use`).send({});
    expect(adsDefault.body.workflow.trigger.filters.sources).toEqual(['Google Ads', 'Meta Ads', 'LinkedIn Ads', 'YouTube Ads']);
  });

  it('adds the WhatsApp steps only when asked, and then says exactly what is left to do', async () => {
    const t = as((await createOwner()).token);
    const plain = (await t.post(`${B}/recipes/new_lead_engagement/use`).send({})).body;
    expect(plain.workflow.steps.some((s: any) => s.type === 'whatsapp')).toBe(false);
    const withWa = (await t.post(`${B}/recipes/new_lead_engagement/use`).send({ includeWhatsApp: true })).body;
    expect(withWa.workflow.steps.some((s: any) => s.type === 'whatsapp')).toBe(true);
    expect(withWa.ready).toBe(false);
    expect(withWa.issues.map((i: any) => i.message).join(' ')).toMatch(/choose a WhatsApp template/);
  });

  it('refuses an unknown recipe and respects permissions', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post(`${B}/recipes/nope/use`).send({})).status).toBe(404);
    const ro = as((await createMember(owner, { permissions: { crmAutomation: READ_ONLY } })).token);
    expect((await ro.post(`${B}/recipes/deal_won/use`).send({})).status).toBe(403);
  });

  it('a recipe workflow really runs: it enrols a new lead, sends the starter email and waits', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const w = (await t.post(`${B}/recipes/new_lead_three_touch/use`).send({})).body.workflow;
    await t.post(`${B}/workflows/${w.id}/activate`).send({}).expect(200);
    await t.post('/api/leads').send(leadPayload({ email: 'meera@example.com', name: 'Meera Nair' })).expect(201);
    await flushAutomationEvents(); await processDueExecutions();
    expect(await AutomationExecution.countDocuments({ workspaceId: owner.id, status: 'waiting' })).toBe(1);
    const mail: any = await EmailOutbox.findOne({ emailType: 'automation.message' }).lean();
    expect(mail).toBeTruthy();
    expect(JSON.stringify(mail)).toContain('Meera');
    expect(JSON.stringify(mail)).not.toMatch(/\{\{/);
    const log: any = await AutomationCommLog.findOne({ workspaceId: owner.id }).lean();
    expect(log.subject).toBe('Welcome, Meera — great to meet you');
  });
});

describe('TC-AUTO-RECIPE-003 starter template library', () => {
  it('lists the library, installs on request (all or chosen), and never duplicates', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const list = (await t.get(`${B}/templates/starter`)).body.items;
    expect(list).toHaveLength(STARTER_TEMPLATES.length);
    expect(list.every((x: any) => x.installed === false)).toBe(true);

    const some = await t.post(`${B}/templates/starter/install`).send({ keys: ['welcome_new_lead', 'deal_won_thanks'] });
    expect(some.status).toBe(201);
    expect(some.body.installed).toBe(2);
    expect(some.body.items.filter((x: any) => x.installed).map((x: any) => x.key).sort()).toEqual(['deal_won_thanks', 'welcome_new_lead']);

    const all = await t.post(`${B}/templates/starter/install`).send({});
    expect(all.body.installed).toBe(STARTER_TEMPLATES.length);
    expect(all.body.items.every((x: any) => x.installed)).toBe(true);
    expect(await AutomationTemplate.countDocuments({ workspaceId: owner.id, channel: 'email', archived: false })).toBe(STARTER_TEMPLATES.length);
    // installed copies preview correctly with sample data
    const tpl = (await t.get(`${B}/templates?channel=email`)).body.items.find((x: any) => x.starterKey === 'welcome_new_lead');
    const p = await t.post(`${B}/templates/${tpl.id}/preview`).send({});
    expect(p.body.missing).toEqual([]);
    expect(p.body.subject).toContain('Priya');
  });

  it('rejects unknown keys, is per-workspace, and installing needs write access', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post(`${B}/templates/starter/install`).send({ keys: ['nope'] })).status).toBe(400);
    await as(owner.token).post(`${B}/templates/starter/install`).send({ keys: ['welcome_new_lead'] }).expect(201);
    const other = await createOwner();
    expect((await as(other.token).get(`${B}/templates/starter`)).body.items.every((x: any) => !x.installed)).toBe(true);
    const ro = as((await createMember(owner, { permissions: { crmAutomationTemplates: READ_ONLY } })).token);
    expect((await ro.get(`${B}/templates/starter`)).status).toBe(200);
    expect((await ro.post(`${B}/templates/starter/install`).send({})).status).toBe(403);
  });
});
