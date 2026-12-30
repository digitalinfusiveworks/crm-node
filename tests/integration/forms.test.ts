/**
 * Website Forms — builder CRUD, publish/duplicate, public render + submission
 * (CORS-open endpoint), submissions inbox and conversion to leads.
 */
import Lead from '../../src/models/Lead';
import { api, as } from '../helpers/api';
import { createOwner, createMember, missingId, READ_ONLY, FULL } from '../helpers/factories';

const FIELDS = [
  { id: 'f_name', type: 'text', label: 'Full name', required: true },
  { id: 'f_email', type: 'email', label: 'Email', required: true },
  { id: 'f_phone', type: 'phone', label: 'WhatsApp' },
  { id: 'f_company', type: 'text', label: 'Company' },
];

async function publishedForm(token: string) {
  const form = (await as(token).post('/api/forms').send({ name: 'Contact us', title: 'Talk to sales', fields: FIELDS })).body.form;
  await as(token).patch(`/api/forms/${form._id}/publish`).expect(200);
  return form;
}

const submit = (formId: string, data: Record<string, any>, extra: Record<string, any> = {}) =>
  api().post(`/api/public/forms/${formId}/submit`).send({ data, ...extra });

describe('Forms builder (/api/forms)', () => {
  it('TC-FORM-001 @smoke creates a draft form, normalizing fields and defaults', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/forms').send({ fields: [{ type: 'email', label: 'Email' }] });
    expect(res.status).toBe(201);
    expect(res.body.form).toMatchObject({
      name: 'Untitled form', status: 'draft',
      stats: { views: 0, submissions: 0, conversionRate: 0 },
      fields: [{ type: 'email', label: 'Email', required: false, order: 0, id: expect.any(String) }],
    });
  });

  it('TC-FORM-002 cannot publish a form with no fields; publish is a toggle', async () => {
    const owner = await createOwner();
    const empty = (await as(owner.token).post('/api/forms').send({ name: 'Empty' })).body.form;
    expect((await as(owner.token).patch(`/api/forms/${empty._id}/publish`)).status).toBe(400);
    const f = (await as(owner.token).post('/api/forms').send({ fields: FIELDS })).body.form;
    expect((await as(owner.token).patch(`/api/forms/${f._id}/publish`)).body.form.status).toBe('published');
    expect((await as(owner.token).patch(`/api/forms/${f._id}/publish`)).body.form.status).toBe('draft');
  });

  it('TC-FORM-003 list, get, update, duplicate (as draft copy) and delete', async () => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    expect((await as(owner.token).get('/api/forms')).body.total).toBe(1);
    expect((await as(owner.token).put(`/api/forms/${f._id}`).send({ name: 'Renamed' })).body.form.name).toBe('Renamed');
    const dup = await as(owner.token).post(`/api/forms/${f._id}/duplicate`);
    expect(dup.body.form).toMatchObject({ name: 'Renamed (copy)', status: 'draft' });
    await as(owner.token).delete(`/api/forms/${f._id}`).expect(200);
    expect((await as(owner.token).get(`/api/forms/${f._id}`)).status).toBe(404);
  });

  it('TC-FORM-004 RBAC and isolation', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { forms: READ_ONLY } });
    const f = await publishedForm(owner.token);
    expect((await as(reader.token).get('/api/forms')).status).toBe(200);
    expect((await as(reader.token).post('/api/forms').send({})).status).toBe(403);
    expect((await as(reader.token).delete(`/api/forms/${f._id}`)).status).toBe(403);
    expect((await as((await createOwner()).token).get(`/api/forms/${f._id}`)).status).toBe(404);
  });
});

describe('Public forms (/api/public/forms)', () => {
  it('TC-FORM-010 @smoke renders a published form (counts a view) and accepts a submission', async () => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const view = await api().get(`/api/public/forms/${f._id}`).set('Origin', 'https://any-customer-site.example');
    expect(view.status).toBe(200);
    expect(view.headers['access-control-allow-origin']).toBe('https://any-customer-site.example');
    expect(view.body.form).toMatchObject({ title: 'Talk to sales', fields: expect.any(Array) });
    expect(JSON.stringify(view.body)).not.toContain('workspaceId');

    const res = await submit(f._id, { f_name: 'Asha', f_email: 'asha@x.test', f_phone: '9876543210', f_phone__countryIso: 'IN', f_company: 'Asha Co' }, { utmSource: 'google' });
    expect(res.status).toBe(201);
    expect(res.body.successMessage).toBeDefined();

    const form = (await as(owner.token).get(`/api/forms/${f._id}`)).body.form;
    expect(form.stats).toMatchObject({ views: 1, submissions: 1, conversionRate: 100 });
    expect(JSON.stringify((await as(owner.token).get('/api/notifications')).body)).toContain('New form submission');
  });

  it('TC-FORM-011 drafts, deleted and malformed ids are 404', async () => {
    const owner = await createOwner();
    const draft = (await as(owner.token).post('/api/forms').send({ fields: FIELDS })).body.form;
    expect((await api().get(`/api/public/forms/${draft._id}`)).status).toBe(404);
    expect((await api().get('/api/public/forms/not-an-id')).status).toBe(404);
    expect((await submit(missingId(), {})).status).toBe(404);
  });

  it.each([
    [undefined, 'Missing submission data'],
    [{ f_email: 'a@b.c' }, 'Missing required field(s): Full name'],
    [{ f_name: 'A', f_email: 'a@b.c', f_phone: '123', f_phone__countryIso: 'IN' }, 'WhatsApp: Phone number must be exactly 10 digits for India'],
  ])('TC-FORM-012 submission validation %j', async (data, message) => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const res = await submit(f._id, data as any);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });
});

describe('Form submissions → leads', () => {
  async function withSubmission() {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    await submit(f._id, { f_name: 'Ravi', f_email: 'ravi@x.test', f_company: 'Ravi Traders' }).expect(201);
    const subs = await as(owner.token).get(`/api/forms/submissions?formId=${f._id}`);
    return { owner, f, sub: subs.body.submissions[0], subs };
  }

  it('TC-FORM-020 @smoke lists submissions and converts one into a lead (idempotent)', async () => {
    const { owner, sub, subs } = await withSubmission();
    expect(subs.body.pagination).toMatchObject({ total: 1, page: 1 });
    const conv = await as(owner.token).post(`/api/forms/submissions/${sub._id}/convert-to-lead`).send({});
    expect(conv.status).toBe(201);
    expect(conv.body.lead).toMatchObject({ name: 'Ravi', email: 'ravi@x.test', company: 'Ravi Traders', status: 'Not Contacted', tags: ['Form: Contact us'] });
    const again = await as(owner.token).post(`/api/forms/submissions/${sub._id}/convert-to-lead`).send({});
    expect(again.status).toBe(409);
    expect(again.body.leadId).toBe(conv.body.lead._id);
    expect(await Lead.countDocuments({ workspaceId: owner.id })).toBe(1);
  });

  it('TC-FORM-021 bulk conversion reports converted and skipped', async () => {
    const { owner, sub } = await withSubmission();
    expect((await as(owner.token).post('/api/forms/submissions/bulk-convert-to-leads').send({})).status).toBe(400);
    const res = await as(owner.token).post('/api/forms/submissions/bulk-convert-to-leads').send({ submissionIds: [sub._id, missingId()] });
    expect(res.body.converted).toHaveLength(1);
    expect(res.body.skipped).toHaveLength(1);
  });

  it('TC-FORM-022 conversion needs forms:read AND leads:write', async () => {
    const { owner, sub } = await withSubmission();
    const m = await createMember(owner, { permissions: { forms: FULL } });
    expect((await as(m.token).post(`/api/forms/submissions/${sub._id}/convert-to-lead`).send({})).status).toBe(403);
  });

  it('TC-FORM-023 deleting a submission is owner-only', async () => {
    const { owner, sub } = await withSubmission();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expect((await as(admin.token).delete(`/api/forms/submissions/${sub._id}`)).status).toBe(403);
    expect((await as(owner.token).delete(`/api/forms/submissions/${sub._id}`)).status).toBe(200);
    expect((await as(owner.token).delete(`/api/forms/submissions/${sub._id}`)).status).toBe(404);
  });
});
