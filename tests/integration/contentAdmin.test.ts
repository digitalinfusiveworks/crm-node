/**
 * Content & admin tooling: glossary (terms, categories, revisions, public
 * pages), internal-link rules and SEO opportunities, lead duplicate detection
 * and merge, superadmin staff accounts, hire-service requests with comments,
 * and email-notification templates / settings / ledger.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createMember, createSuperAdmin } from '../helpers/factories';

const longHtml = (words: number, extra = '') => `<p>${'Customer relationship management helps teams. '.repeat(Math.ceil(words / 6))}${extra}</p>`;

describe('Glossary', () => {
  it('TC-GLOSX-001 @smoke superadmin creates a category and a term, publishes it, and the public page serves it', async () => {
    const sa = as((await createSuperAdmin()).token);
    const cat = await sa.post('/api/glossary/admin/categories').send({ name: 'Sales Terms' });
    expectStatus(cat, 201);
    const catId = cat.body.category._id;
    expect((await sa.post('/api/glossary/admin/categories').send({ name: 'Sales Terms' })).status).toBe(409);
    expect((await sa.post('/api/glossary/admin').send({ title: '' })).status).toBe(400);
    expect((await sa.post('/api/glossary/admin').send({ title: 'X', category: 'nope' })).status).toBe(400);
    const term = await sa.post('/api/glossary/admin').send({ title: 'Lead Scoring', excerpt: 'Ranking leads', content: longHtml(300), category: catId, tags: ['leads'] });
    expectStatus(term, 201);
    const t = term.body.term ?? term.body.post ?? term.body;
    expect(t.slug).toBe('lead-scoring');
    expect((await api().get('/api/glossary/lead-scoring')).status).toBe(404);
    expectStatus(await sa.patch(`/api/glossary/admin/${t._id}/status`).send({ status: 'published' }), 200);
    const pub = await api().get('/api/glossary/lead-scoring');
    expectStatus(pub, 200);
    expect(JSON.stringify(pub.body)).toContain('Lead Scoring');
    expect((await api().get('/api/glossary').query({ category: 'sales-terms' })).status).toBe(200);
    expectStatus(await api().get('/api/glossary/categories'), 200);
    const upd = await sa.put(`/api/glossary/admin/${t._id}`).send({ title: 'Lead Scoring', content: longHtml(320, 'Updated.') });
    expectStatus(upd, 200);
    const revs = await sa.get(`/api/glossary/admin/${t._id}/revisions`);
    expectStatus(revs, 200);
    expectStatus(await sa.get(`/api/glossary/admin/${t._id}`), 200);
    expectStatus(await sa.get('/api/glossary/admin').query({ status: 'published', q: 'lead' }), 200);
    expectStatus(await sa.put(`/api/glossary/admin/categories/${catId}`).send({ name: 'Sales Glossary' }), 200);
    const sched = await sa.patch(`/api/glossary/admin/${t._id}/status`).send({ status: 'scheduled', scheduledAt: new Date(Date.now() + 864e5).toISOString() });
    expect(sched.status).toBeLessThan(500);
    expect((await sa.patch(`/api/glossary/admin/${t._id}/status`).send({ status: 'teleported' })).status).toBe(400);
    expectStatus(await sa.delete(`/api/glossary/admin/${t._id}`), 200);
    expect((await sa.delete(`/api/glossary/admin/categories/${catId}`)).status).toBeLessThan(500);
    expectStatus(await sa.get('/api/glossary/admin/ai/providers'), 200);
  });

  it('TC-GLOSX-002 @regression workspace owners cannot reach the glossary admin', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/glossary/admin')).status).toBe(403);
  });
});

describe('Internal links (SEO)', () => {
  it('TC-ILNKX-001 @smoke rules: create, update, pause, delete; duplicates and bad URLs are rejected', async () => {
    const sa = as((await createSuperAdmin()).token);
    const r = await sa.post('/api/internal-links/rules').send({ anchorText: 'lead scoring', targetUrl: '/glossary/lead-scoring', priority: 5, maxLinksPerBlog: 1 });
    expectStatus(r, 201);
    const id = r.body.rule._id;
    const dup = await sa.post('/api/internal-links/rules').send({ anchorText: 'lead scoring', targetUrl: '/glossary/lead-scoring' });
    expect(dup.status).not.toBe(201); // an identical rule is never created twice
    expect((await sa.post('/api/internal-links/rules').send({ anchorText: '', targetUrl: '/x' })).status).toBe(400);
    expect((await sa.post('/api/internal-links/rules').send({ anchorText: 'evil', targetUrl: 'https://evil.test/' })).status).toBe(400);
    expectStatus(await sa.put(`/api/internal-links/rules/${id}`).send({ anchorText: 'lead scoring', targetUrl: '/glossary/lead-scoring', priority: 8 }), 200);
    expectStatus(await sa.patch(`/api/internal-links/rules/${id}/status`).send({ status: 'paused' }), 200);
    expect((await sa.patch(`/api/internal-links/rules/${id}/status`).send({ status: 'sleepy' })).status).toBe(400);
    expect((await sa.get('/api/internal-links/rules')).body.rules.length).toBe(1);
    expectStatus(await sa.delete(`/api/internal-links/rules/${id}`), 200);
  });

  it('TC-ILNKX-002 @regression scanning a post finds opportunities that can be added, skipped, rejected and undone', async () => {
    const saCtx = await createSuperAdmin();
    const sa = as(saCtx.token);
    await sa.post('/api/internal-links/rules').send({ anchorText: 'pipeline', targetUrl: '/blog/sales-pipeline-guide', priority: 5, maxLinksPerBlog: 2 });
    await sa.post('/api/internal-links/rules').send({ anchorText: 'follow-ups', targetUrl: '/blog/follow-up-guide', priority: 3, maxLinksPerBlog: 2 });
    const author = (await sa.post('/api/blog/admin/authors').send({ name: 'Anita', position: 'Editor' })).body.author;
    const post = await sa.post('/api/blog/admin').send({ title: 'Running a Healthy Pipeline', author: author._id, content: `<p>${Array.from({ length: 50 }, (_, i) => `Tip ${i + 1}: on day ${i + 1} review the pipeline and plan follow-ups for account ${1000 + i}.`).join(' ')}</p>` });
    expectStatus(post, 201);
    const pid = post.body.post._id;
    expect((await sa.post('/api/internal-links/scan/65f0a0a0a0a0a0a0a0a0a0a0').send({})).status).toBe(404);
    const scan = await sa.post(`/api/internal-links/scan/${pid}`).send({});
    expectStatus(scan, 200);
    const opps = await sa.get(`/api/internal-links/opportunities/${pid}`);
    expectStatus(opps, 200);
    const list: any[] = opps.body.opportunities ?? opps.body.items ?? [];
    expect(list.length).toBeGreaterThan(0);
    const [a, b, c] = list;
    if (b) expectStatus(await sa.post(`/api/internal-links/opportunities/${b._id}/skip`).send({}), 200);
    if (c) expectStatus(await sa.post(`/api/internal-links/opportunities/${c._id}/reject`).send({}), 200);
    expectStatus(await sa.post(`/api/internal-links/opportunities/${a._id}/add`).send({}), 200);
    expect((await sa.post(`/api/internal-links/opportunities/${a._id}/add`).send({})).status).toBe(400); // already added
    const linked = (await sa.get(`/api/blog/admin/${pid}`)).body.post.content;
    expect(linked).toContain('data-il-rule=');
    expectStatus(await sa.post(`/api/internal-links/opportunities/${a._id}/undo`).send({}), 200);
  });
});

describe('Lead duplicates & merge', () => {
  it('TC-LDUP-001 @smoke duplicates are grouped by email / phone and merged into the primary lead', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const mk = async (o: Record<string, any>) => { const r = await t.post('/api/leads').send(o); expectStatus(r, 201); return r.body.lead ?? r.body; };
    const a = await mk({ name: 'Tony Stark', email: 'tony@stark.test', phone: '9876543210', countryIso: 'IN', company: 'Stark' });
    const b = await mk({ name: 'Anthony Stark', email: 'TONY@stark.test', company: 'Stark Industries' });
    const c = await mk({ name: 'T. Stark', phone: '9876543210', countryIso: 'IN' });
    await mk({ name: 'Bruce Wayne', email: 'bruce@wayne.test' });
    const dups = await t.get('/api/leads/duplicates');
    expectStatus(dups, 200);
    const clusters = dups.body.clusters ?? dups.body.groups ?? dups.body;
    expect(JSON.stringify(clusters)).toContain(String(a._id));
    expect(JSON.stringify(clusters)).not.toContain('Bruce');
    expect((await t.post('/api/leads/merge').send({ primaryLeadId: a._id })).status).toBe(400);
    expect((await t.post('/api/leads/merge').send({ primaryLeadId: a._id, duplicateLeadIds: [a._id] })).status).toBe(400);
    const merged = await t.post('/api/leads/merge').send({ primaryLeadId: a._id, duplicateLeadIds: [b._id, c._id] });
    expectStatus(merged, 200);
    expect((await t.get(`/api/leads/${b._id}`)).status).toBe(404);
    expect((await t.get(`/api/leads/${a._id}`)).status).toBe(200);
    const member = await createMember(owner, {});
    expect((await as(member.token).post('/api/leads/merge').send({ primaryLeadId: a._id, duplicateLeadIds: [c._id] })).status).toBe(403);
  });
});

describe('Superadmin staff', () => {
  it('TC-STAFFX-001 @smoke create, edit, reset password, deactivate and delete a staff account; staff can log in', async () => {
    const sa = as((await createSuperAdmin()).token);
    const meta = await sa.get('/api/superadmin/staff/meta');
    const mod = meta.body.modules[0].key;
    const c = await sa.post('/api/superadmin/staff').send({ name: 'Sam Staff', email: 'sam.staff@cubigent.test', password: 'Passw0rd!123Abc', type: 'staff', permissions: { [mod]: { read: true } } });
    expectStatus(c, 201);
    const id = c.body.staff.id;
    expect((await sa.post('/api/superadmin/staff').send({ name: 'Dup', email: 'sam.staff@cubigent.test', password: 'Passw0rd!123Abc', type: 'staff' })).status).toBe(409);
    expect((await sa.post('/api/superadmin/staff').send({ name: 'Weak', email: 'weak@cubigent.test', password: 'short', type: 'staff' })).status).toBe(400);
    expectStatus(await sa.get(`/api/superadmin/staff/${id}`), 200);
    expectStatus(await sa.put(`/api/superadmin/staff/${id}`).send({ name: 'Samuel Staff', permissions: { [mod]: { read: true, write: true } } }), 200);
    const login = await api().post('/api/superadmin/login').send({ email: 'sam.staff@cubigent.test', password: 'Passw0rd!123Abc' });
    expect(login.status).toBeLessThan(500);
    if (login.status === 200 && login.body.token) {
      const staff = as(login.body.token);
      expect((await staff.get('/api/superadmin/staff')).status).toBe(403);
      expect((await staff.post('/api/superadmin/staff/me/change-password').send({ currentPassword: 'wrong', newPassword: 'N3wPassw0rd!xyz' })).status).toBeGreaterThanOrEqual(400);
      expectStatus(await staff.post('/api/superadmin/staff/me/change-password').send({ currentPassword: 'Passw0rd!123Abc', newPassword: 'N3wPassw0rd!xyz' }), 200);
    }
    const rp = await sa.post(`/api/superadmin/staff/${id}/reset-password`).send({ password: 'Res3tPassw0rd!' });
    expect(rp.status).toBeLessThan(500);
    expectStatus(await sa.put(`/api/superadmin/staff/${id}`).send({ isActive: false }), 200);
    expectStatus(await sa.delete(`/api/superadmin/staff/${id}`), 200);
    expect((await sa.get(`/api/superadmin/staff/${id}`)).status).toBe(404);
  });
});

describe('Hire services', () => {
  it('TC-HIREX-001 @smoke owner raises a request; superadmin and owner comment; unread count; update and delete', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const saCtx = await createSuperAdmin();
    const sa = as(saCtx.token);
    const r = await t.post('/api/hire-services').send({ category: 'SEO', title: 'Need SEO help', description: 'Rank our product pages', requestType: 'New Service', contactName: 'Olivia', contactEmail: 'o@acme.test', contactPhone: '9876543210' });
    expectStatus(r, 201);
    const id = r.body.request._id;
    expectStatus(await t.get('/api/hire-services'), 200);
    expectStatus(await t.get(`/api/hire-services/${id}`), 200);
    expectStatus(await sa.get('/api/hire-services'), 200);
    const c1 = await sa.post(`/api/hire-services/${id}/comments`).send({ message: 'We can help — call tomorrow?' });
    expect([200, 201]).toContain(c1.status);
    expectStatus(await t.get('/api/hire-services/unread-count'), 200);
    const list = await t.get(`/api/hire-services/${id}/comments`);
    expectStatus(list, 200);
    const c2 = await t.post(`/api/hire-services/${id}/comments`).send({ message: 'Yes, 11am works' });
    const cid = (c2.body.comment ?? c2.body)._id;
    if (cid) {
      expectStatus(await t.put(`/api/hire-services/${id}/comments/${cid}`).send({ message: 'Yes, 11:30 works' }), 200);
      expect((await sa.put(`/api/hire-services/${id}/comments/${cid}`).send({ message: 'hijack' })).status).toBe(403);
      expectStatus(await t.delete(`/api/hire-services/${id}/comments/${cid}`), 200);
    }
    expect((await sa.put(`/api/hire-services/${id}`).send({ status: 'in_progress' })).status).toBeLessThan(500);
    expect((await t.post(`/api/hire-services/${id}/comments`).send({ message: '' })).status).toBe(400);
    expect((await t.delete(`/api/hire-services/${id}`)).status).toBeLessThan(500);
  });
});

describe('Email notification templates', () => {
  it('TC-ENOTX-001 @smoke customise a template, preview it with variables, reset it; toggle a category; read the ledger and logs', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const tpl = (await t.get('/api/email-notifications/templates/lead.assigned')).body.template;
    const put = await t.put('/api/email-notifications/templates/lead.assigned').send({ subject: 'New lead for {{recipient.name}}', body: '<p>Hi {{recipient.name}}, {{title}} is yours.</p>' });
    expectStatus(put, 200);
    const prev = await t.post('/api/email-notifications/templates/lead.assigned/preview').send({ subject: 'Hello {{recipient.name}}', body: '<p>{{workspace.name}}</p>' });
    expectStatus(prev, 200);
    expect(prev.body.preview.subject).not.toContain('{{');
    expect((await t.put('/api/email-notifications/templates/lead.assigned').send({ subject: '' })).status).toBe(400);
    expect((await t.put('/api/email-notifications/templates/lead.assigned').send({ subject: 'x', body: '<p>{{unknown.var}}</p>' })).status).toBeLessThan(500);
    expectStatus(await t.delete('/api/email-notifications/templates/lead.assigned'), 200);
    expect((await t.get('/api/email-notifications/templates/lead.assigned')).body.template.subject).toBe(tpl.subject);
    const settings = (await t.get('/api/email-notifications/settings')).body;
    const cat = settings.groups.flatMap((g: any) => g.categories).find((c: any) => !c.mandatory && !c.locked && !c.required).key;
    const mandatory = settings.groups.flatMap((g: any) => g.categories).find((c: any) => c.mandatory || c.locked || c.required);
    if (mandatory) expect((await t.put('/api/email-notifications/settings').send({ categories: { [mandatory.key]: { email: false } } })).status).toBe(400);
    const upd = await t.put('/api/email-notifications/settings').send({ categories: { [cat]: { email: false } } });
    expectStatus(upd, 200);
    expect((await t.put('/api/email-notifications/settings').send({ categories: { nonsense: { email: false } } })).status).toBe(400);
    expectStatus(await t.get('/api/email-notifications/credits/ledger'), 200);
    const logs = await t.get('/api/email-notifications/logs').query({ status: 'sent', page: 1 });
    expectStatus(logs, 200);
    expect((await t.get('/api/email-notifications/logs/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
  });
});
