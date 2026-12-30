/**
 * Website popups end to end: build from a system template, publish, the
 * public runtime (config by key, share links, events, submissions with spam
 * defences), the submissions inbox (export, tag, assign, create lead, delete),
 * campaigns, templates, settings / key rotation and analytics.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { seedSystemPopupTemplates } from '../../src/services/popupFormService';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

async function published(type = 'newsletter') {
  await seedSystemPopupTemplates();
  const owner = await createOwner();
  const t = as(owner.token);
  const tpl = (await t.get('/api/popup-forms/templates')).body.templates.find((x: any) => x.key === type);
  const p = await t.post(`/api/popup-forms/templates/${tpl._id}/create`).send({ name: `${type} popup` });
  expectStatus(p, 201);
  const id = p.body.popup._id;
  expectStatus(await t.post(`/api/popup-forms/${id}/publish`).send({}), 200);
  const key = (await t.get('/api/popup-forms/settings')).body.publicKey;
  const popup = (await t.get(`/api/popup-forms/${id}`)).body.popup;
  return { owner, t, id, key, popup };
}

const submit = (id: string, key: string, data: Record<string, any>, extra: Record<string, any> = {}) =>
  api().post(`/api/public/popup-forms/${id}/submit`).set('User-Agent', UA).send({ key, data, _t: 5000, pageUrl: 'https://acme.test/pricing', utm: { source: 'google' }, ...extra });

describe('Popup builder', () => {
  it('TC-POPF-001 @smoke a popup built from a system template publishes and is served by the public config', async () => {
    const { key, popup } = await published();
    expect(popup.status).toBe('published');
    const cfg = await api().get('/api/public/popup-forms/config').query({ key, url: 'https://acme.test/pricing', device: 'desktop' });
    expectStatus(cfg, 200);
    expect(cfg.body.popups.map((p: any) => p.slug)).toContain(popup.slug);
    expect(JSON.stringify(cfg.body)).not.toMatch(/workspaceId|createdBy/);
    const share = await api().get(`/api/public/popup-forms/share/${popup.slug}`);
    expectStatus(share, 200);
    expect(share.body.popup.slug).toBe(popup.slug);
  });

  it('TC-POPF-002 @regression publishing an empty popup lists what to fix; pause / archive / delete', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const p = await t.post('/api/popup-forms').send({ name: 'Empty' });
    const bad = await t.post(`/api/popup-forms/${p.body.popup._id}/publish`).send({});
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('POPUP_INVALID');
    expect(bad.body.issues.length).toBeGreaterThan(0);
    const { t: t2, id } = await published();
    for (const action of ['pause', 'unpublish', 'archive', 'duplicate']) {
      const r = await t2.post(`/api/popup-forms/${id}/${action}`).send({});
      expect(r.status).toBeLessThan(500);
    }
    expectStatus(await t2.delete(`/api/popup-forms/${id}`), 200);
    expect((await t2.get(`/api/popup-forms/${id}`)).status).toBe(404);
  });
});

describe('Popup public runtime & submissions', () => {
  it('TC-POPF-010 @smoke a visitor submission lands in the inbox with UTM data and can become a lead', async () => {
    const { t, id, key, popup } = await published();
    const emailKey = popup.fields.find((f: any) => f.type === 'email').id;
    expect((await api().post(`/api/public/popup-forms/${id}/events`).set('User-Agent', UA).send({ key, events: [{ type: 'viewed' }, { type: 'engaged' }, { type: 'form_started' }, { type: 'bogus' }] })).status).toBe(202);
    expect((await api().post(`/api/public/popup-forms/${id}/events`).set('User-Agent', UA).send({ key, events: [{ type: 'bogus' }] })).status).toBe(400);
    const ok = await submit(id, key, { [emailKey]: 'lea@acme.test' });
    expectStatus(ok, 201);
    expect(ok.body.ok).toBe(true);
    const inbox = await t.get('/api/popup-forms/submissions').query({ popupId: id });
    expect(inbox.body.pagination.total).toBe(1);
    const s = inbox.body.submissions[0];
    const one = await t.get(`/api/popup-forms/submissions/${s._id}`);
    expectStatus(one, 200);
    expect(JSON.stringify(one.body)).toContain('lea@acme.test');
    const lead = await t.post(`/api/popup-forms/submissions/${s._id}/create-lead`).send({});
    expect(lead.status).toBeLessThan(500);
    const analytics = await t.get(`/api/popup-forms/${id}/analytics`);
    expect(analytics.status).toBeLessThan(500);
    const overview = await t.get('/api/popup-forms/analytics').query({ from: '2026-01-01', to: '2026-12-31' });
    expectStatus(overview, 200);
  });

  it('TC-POPF-011 @regression spam defences: honeypot, too-fast and bot user agents are silently dropped', async () => {
    const { t, id, key, popup } = await published();
    const emailKey = popup.fields.find((f: any) => f.type === 'email').id;
    const data = { [emailKey]: 'bot@spam.test' };
    expect((await submit(id, key, data, { _hp: 'gotcha' })).status).toBe(201);
    expect((await submit(id, key, data, { _t: 100 })).status).toBe(201);
    expect((await api().post(`/api/public/popup-forms/${id}/submit`).set('User-Agent', 'curl/8.0').send({ key, data, _t: 5000 })).status).toBe(201);
    expect((await t.get('/api/popup-forms/submissions')).body.pagination.total).toBe(0);
  });

  it('TC-POPF-012 @regression invalid data and wrong keys are rejected', async () => {
    const { id, key, popup } = await published();
    const emailKey = popup.fields.find((f: any) => f.type === 'email').id;
    const bad = await submit(id, key, { [emailKey]: 'not-an-email' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('VALIDATION_FAILED');
    expect((await submit(id, key, {})).status).toBe(422);
    expect((await submit(id, 'pk_wrong', { [emailKey]: 'a@b.test' })).status).toBeGreaterThanOrEqual(400);
    expect((await api().get('/api/public/popup-forms/share/nope-000000')).status).toBe(404);
    expect((await api().get('/api/public/popup-forms/popup.js')).headers['content-type']).toMatch(/javascript/);
  });

  it('TC-POPF-013 @regression inbox tools: export, tag, assign, delete and bulk delete', async () => {
    const { owner, t, id, key, popup } = await published('lead_capture');
    const fields = popup.fields;
    const data: Record<string, any> = {};
    for (const f of fields) data[f.id] = f.type === 'email' ? `x${Math.random().toString(36).slice(2, 6)}@acme.test` : f.type === 'phone' ? '+919876543210' : 'Test';
    expectStatus(await submit(id, key, data), 201);
    expectStatus(await submit(id, key, { ...data, [fields.find((f: any) => f.type === 'email').id]: 'second@acme.test' }), 201);
    const ids = (await t.get('/api/popup-forms/submissions')).body.submissions.map((s: any) => s._id);
    expect(ids).toHaveLength(2);
    const ex = await t.post('/api/popup-forms/submissions/export').send({ ids });
    expect(ex.status).toBe(200);
    expect((await t.post('/api/popup-forms/submissions/bulk-tag').send({ ids })).status).toBe(400);
    expectStatus(await t.post('/api/popup-forms/submissions/bulk-tag').send({ ids, tags: ['hot'] }), 200);
    const rep = await createMember(owner, { accessLevel: 'Admin', name: 'Sam Sales' });
    const asg = await t.post(`/api/popup-forms/submissions/${ids[0]}/assign`).send({ assigneeId: rep.id, assigneeModel: 'TeamMember' });
    expect(asg.status).toBeLessThan(500);
    expect((await t.post('/api/popup-forms/submissions/bulk-assign').send({ ids, assigneeId: rep.id })).status).toBeLessThan(500);
    expectStatus(await t.delete(`/api/popup-forms/submissions/${ids[0]}`), 200);
    expectStatus(await t.post('/api/popup-forms/submissions/bulk-delete').send({ ids: [ids[1]] }), 200);
    expect((await t.get('/api/popup-forms/submissions')).body.pagination.total).toBe(0);
  });
});

describe('Campaigns, templates & settings', () => {
  it('TC-POPF-020 @smoke campaigns group popups and report analytics', async () => {
    const { t, id } = await published();
    const c = await t.post('/api/popup-forms/campaigns').send({ name: 'Diwali', startAt: '2026-11-01T00:00:00Z', endAt: '2026-11-30T00:00:00Z', color: '#ff8800' });
    expectStatus(c, 201);
    const cid = c.body.campaign._id;
    expect((await t.post('/api/popup-forms/campaigns').send({ name: '' })).status).toBe(400);
    expectStatus(await t.post(`/api/popup-forms/campaigns/${cid}/popups`).send({ popupIds: [id] }), 200);
    const got = await t.get(`/api/popup-forms/campaigns/${cid}`);
    expect(got.body.campaign.popupsCount).toBe(1);
    expectStatus(await t.get(`/api/popup-forms/campaigns/${cid}/analytics`), 200);
    expectStatus(await t.put(`/api/popup-forms/campaigns/${cid}`).send({ status: 'active', description: 'Festive' }), 200);
    expect((await t.get('/api/popup-forms/campaigns').query({ status: 'active' })).body.campaigns.length).toBe(1);
    expectStatus(await t.delete(`/api/popup-forms/campaigns/${cid}/popups/${id}`), 200);
    expectStatus(await t.delete(`/api/popup-forms/campaigns/${cid}`), 200);
  });

  it('TC-POPF-021 @regression custom templates: create, edit, use, delete; system templates are read-only', async () => {
    await seedSystemPopupTemplates();
    const owner = await createOwner();
    const t = as(owner.token);
    const mine = await t.post('/api/popup-forms/templates').send({ name: 'Our template', type: 'newsletter' });
    expectStatus(mine, 201);
    const tid = mine.body.template._id;
    expectStatus(await t.get(`/api/popup-forms/templates/${tid}`), 200);
    expectStatus(await t.put(`/api/popup-forms/templates/${tid}`).send({ name: 'Our template v2', description: 'Brand' }), 200);
    expectStatus(await t.post(`/api/popup-forms/templates/${tid}/create`).send({ name: 'From mine' }), 201);
    const sys = (await t.get('/api/popup-forms/templates')).body.templates.find((x: any) => x.isSystemTemplate);
    expect((await t.put(`/api/popup-forms/templates/${sys._id}`).send({ name: 'Hack' })).status).toBeGreaterThanOrEqual(400);
    expect((await t.delete(`/api/popup-forms/templates/${sys._id}`)).status).toBeGreaterThanOrEqual(400);
    expectStatus(await t.delete(`/api/popup-forms/templates/${tid}`), 200);
  });

  it('TC-POPF-022 @regression settings update, key rotation invalidates the old key, audit log records it', async () => {
    const { t, key } = await published();
    expectStatus(await t.put('/api/popup-forms/settings').send({ tracking: { enabled: true, storeIpAddress: true }, spam: { minSubmitSeconds: 3, blockedEmailDomains: ['mailinator.com'] } }), 200);
    const rot = await t.post('/api/popup-forms/settings/rotate-key').send({});
    expectStatus(rot, 200);
    expect(rot.body.publicKey).not.toBe(key);
    expect((await api().get('/api/public/popup-forms/config').query({ key })).status).toBe(404);
    expectStatus(await api().get('/api/public/popup-forms/config').query({ key: rot.body.publicKey }), 200);
    const log = await t.get('/api/popup-forms/audit-log');
    expect(log.body.pagination.total).toBeGreaterThan(0);
  });
});
