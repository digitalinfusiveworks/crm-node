import { test, expect } from '../support/fixtures';

const FIELDS = [
  { id: 'name', type: 'text', label: 'Name', required: true },
  { id: 'email', type: 'email', label: 'Email', required: true },
];

test.describe('Public lead capture (website forms, booking, contact)', () => {
  test('TC-PUB-E2E-001 @smoke website form submission → inbox → lead', async ({ owner, anon }) => {
    const form = (await (await owner.api.post('/api/forms', { name: 'Website contact', fields: FIELDS })).json()).form;
    await owner.api.patch(`/api/forms/${form._id}/publish`);
    expect((await anon.get(`/api/public/forms/${form._id}`)).status()).toBe(200);
    const sub = await anon.post(`/api/public/forms/${form._id}/submit`, { data: { name: 'Web Visitor', email: 'visitor@web.test' }, utmSource: 'google' });
    expect(sub.status()).toBe(201);
    const inbox = await (await owner.api.get('/api/forms/submissions', { formId: form._id })).json();
    const conv = await owner.api.post(`/api/forms/submissions/${inbox.submissions[0]._id}/convert-to-lead`, {});
    expect((await conv.json()).lead).toMatchObject({ name: 'Web Visitor', email: 'visitor@web.test' });
  });

  test('TC-PUB-E2E-002 @smoke public appointment booking blocks double-booking', async ({ owner, anon }) => {
    const f = (await (await owner.api.post('/api/appointment-forms', { name: 'Demo call', fields: FIELDS })).json()).form;
    await owner.api.patch(`/api/appointment-forms/${f._id}/publish`);
    const { slots } = await (await anon.get(`/api/public/appointment-forms/${f._id}/slots`)).json();
    expect(slots.length).toBeGreaterThan(0);
    const body = { data: { name: 'Prospect', email: 'p@x.test' }, selectedSlot: slots[0] };
    expect((await anon.post(`/api/public/appointment-forms/${f._id}/submit`, body)).status()).toBe(201);
    expect((await anon.post(`/api/public/appointment-forms/${f._id}/submit`, body)).status()).toBe(409);
  });

  test('TC-PUB-E2E-003 @regression marketing-site contact inquiry validates input', async ({ anon }) => {
    const ok = await anon.post('/api/contact-inquiries', {
      fullName: 'Lead Gen', workEmail: 'lg@x.test', phone: '9876543210', companyName: 'X', jobRole: 'sales', companySize: '1-10',
    });
    expect(ok.status()).toBe(201);
    expect((await anon.post('/api/contact-inquiries', { fullName: 'x' })).status()).toBe(400);
  });

  test('TC-PUB-E2E-004 @regression health and sitemap are public', async ({ anon }) => {
    expect((await (await anon.get('/health')).json()).status).toBe('ok');
    const sm = await anon.get('/sitemap.xml');
    expect(sm.headers()['content-type']).toMatch(/xml/);
  });
});
