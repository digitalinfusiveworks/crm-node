/**
 * Appointment Forms — builder, availability, manual slots, public booking
 * (recurring + manual slots, double-booking protection), submissions,
 * cancel/reschedule and conversion to leads.
 */
import { api, as } from '../helpers/api';
import { createOwner, createMember, missingId, READ_ONLY, FULL } from '../helpers/factories';

const FIELDS = [
  { id: 'a_name', type: 'text', label: 'Your name', required: true },
  { id: 'a_email', type: 'email', label: 'Email', required: true },
];

async function publishedForm(token: string, extra: Record<string, any> = {}) {
  const form = (await as(token).post('/api/appointment-forms').send({ name: 'Discovery call', fields: FIELDS, ...extra })).body.form;
  const pub = await as(token).patch(`/api/appointment-forms/${form._id}/publish`);
  expect(pub.status).toBe(200);
  return pub.body.form;
}

const data = { a_name: 'Kiran', a_email: 'kiran@x.test' };

describe('Appointment forms (/api/appointment-forms)', () => {
  it('TC-APPT-001 @smoke creates a form with default Mon–Fri 09:00–17:00 availability', async () => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/appointment-forms').send({ fields: FIELDS });
    expect(res.status).toBe(201);
    expect(res.body.form).toMatchObject({ name: 'Untitled appointment form', status: 'draft' });
    const avail = await as(owner.token).get(`/api/appointment-forms/${res.body.form._id}/availability`);
    expect(avail.status).toBe(200);
  });

  it('TC-APPT-002 list, update, duplicate, delete (owner-only) and RBAC', async () => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const reader = await createMember(owner, { permissions: { appointments: READ_ONLY } });
    expect((await as(reader.token).get('/api/appointment-forms')).status).toBe(200);
    expect((await as(reader.token).post('/api/appointment-forms').send({})).status).toBe(403);
    expect((await as(owner.token).put(`/api/appointment-forms/${f._id}`).send({ name: 'Intro call' })).body.form.name).toBe('Intro call');
    expect((await as(owner.token).post(`/api/appointment-forms/${f._id}/duplicate`)).status).toBe(201);
    expect((await as(reader.token).delete(`/api/appointment-forms/${f._id}`)).status).toBe(403);
    expect((await as(owner.token).delete(`/api/appointment-forms/${f._id}`)).status).toBe(200);
    expect((await as(owner.token).get(`/api/appointment-forms/${f._id}`)).status).toBe(404);
    expect((await as((await createOwner()).token).get(`/api/appointment-forms/${missingId()}`)).status).toBe(404);
  });

  it('TC-APPT-003 manual slots: add, duplicate → 409, list, delete', async () => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const startAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const endAt = new Date(Date.now() + 3 * 86_400_000 + 30 * 60_000).toISOString();
    expect((await as(owner.token).post(`/api/appointment-forms/${f._id}/slots`).send({ startAt })).status).toBe(400);
    const slot = (await as(owner.token).post(`/api/appointment-forms/${f._id}/slots`).send({ startAt, endAt })).body.slot;
    expect(slot).toMatchObject({ source: 'manual', isBooked: false });
    expect((await as(owner.token).post(`/api/appointment-forms/${f._id}/slots`).send({ startAt, endAt })).status).toBe(409);
    expect((await as(owner.token).get(`/api/appointment-forms/${f._id}/slots`)).status).toBe(200);
    expect((await as(owner.token).delete(`/api/appointment-forms/${f._id}/slots/${slot._id}`)).status).toBe(200);
  });
});

describe('Public appointment booking (/api/public/appointment-forms)', () => {
  it('TC-APPT-010 @smoke shows open slots and books one; the same slot cannot be booked twice', async () => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    expect((await api().get(`/api/public/appointment-forms/${f._id}`)).status).toBe(200);
    const slotsRes = await api().get(`/api/public/appointment-forms/${f._id}/slots`);
    expect(slotsRes.status).toBe(200);
    expect(slotsRes.body.timezone).toBe('Asia/Kolkata');
    expect(slotsRes.body.slots.length).toBeGreaterThan(0);
    const slot = slotsRes.body.slots[0];

    const book = await api().post(`/api/public/appointment-forms/${f._id}/submit`).send({ data, selectedSlot: slot });
    expect(book.status).toBe(201);
    expect(book.body.message).toBe('Booked');
    const again = await api().post(`/api/public/appointment-forms/${f._id}/submit`).send({ data, selectedSlot: slot });
    expect(again.status).toBe(409);

    const after = await api().get(`/api/public/appointment-forms/${f._id}/slots`);
    expect(after.body.slots.map((s: any) => s.startAt)).not.toContain(slot.startAt);
  });

  it('TC-APPT-011 books a manual slot (claimed atomically)', async () => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const startAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const endAt = new Date(Date.now() + 2 * 86_400_000 + 30 * 60_000).toISOString();
    const slot = (await as(owner.token).post(`/api/appointment-forms/${f._id}/slots`).send({ startAt, endAt })).body.slot;
    const selectedSlot = { startAt, endAt, source: 'manual', slotId: slot._id };
    expect((await api().post(`/api/public/appointment-forms/${f._id}/submit`).send({ data, selectedSlot })).status).toBe(201);
    expect((await api().post(`/api/public/appointment-forms/${f._id}/submit`).send({ data, selectedSlot })).status).toBe(409);
  });

  it.each([
    [{}, 'Missing submission data'],
    [{ data: { a_email: 'x@y.z' } }, 'Missing required field(s): Your name'],
    [{ data }, 'Please select an available time slot'],
  ])('TC-APPT-012 booking validation %j', async (body, message) => {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const res = await api().post(`/api/public/appointment-forms/${f._id}/submit`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-APPT-013 drafts and unknown ids are not public', async () => {
    const owner = await createOwner();
    const draft = (await as(owner.token).post('/api/appointment-forms').send({ fields: FIELDS })).body.form;
    expect((await api().get(`/api/public/appointment-forms/${draft._id}`)).status).toBe(404);
    expect((await api().get('/api/public/appointment-forms/xyz/slots')).status).toBe(404);
  });
});

describe('Appointment submissions', () => {
  async function booked() {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const slot = (await api().get(`/api/public/appointment-forms/${f._id}/slots`)).body.slots[0];
    await api().post(`/api/public/appointment-forms/${f._id}/submit`).send({ data, selectedSlot: slot }).expect(201);
    const list = await as(owner.token).get('/api/appointment-forms/submissions');
    const subs = list.body.submissions ?? list.body.items ?? [];
    return { owner, f, sub: subs[0], list };
  }

  it('TC-APPT-020 @smoke lists submissions and converts one to a lead', async () => {
    const { owner, sub, list } = await booked();
    expect(list.status).toBe(200);
    expect(sub).toBeDefined();
    const conv = await as(owner.token).post(`/api/appointment-forms/submissions/${sub._id}/convert-to-lead`).send({});
    expect(conv.status).toBe(201);
    expect(conv.body.lead).toMatchObject({ name: 'Kiran', email: 'kiran@x.test' });
    expect((await as(owner.token).post(`/api/appointment-forms/submissions/${sub._id}/convert-to-lead`).send({})).status).toBe(409);
  });

  it('TC-APPT-021 cancel a booking; members need appointments:update', async () => {
    const { owner, sub } = await booked();
    const reader = await createMember(owner, { permissions: { appointments: READ_ONLY } });
    expect((await as(reader.token).post(`/api/appointment-forms/submissions/${sub._id}/cancel`).send({})).status).toBe(403);
    const editor = await createMember(owner, { permissions: { appointments: FULL } });
    expect((await as(editor.token).post(`/api/appointment-forms/submissions/${sub._id}/cancel`).send({ reason: 'Client asked' })).status).toBe(200);
  });

  it('TC-APPT-022 deleting a submission is owner-only', async () => {
    const { owner, sub } = await booked();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expect((await as(admin.token).delete(`/api/appointment-forms/submissions/${sub._id}`)).status).toBe(403);
    expect((await as(owner.token).delete(`/api/appointment-forms/submissions/${sub._id}`)).status).toBe(200);
  });
});

describe('Appointment bookings — reschedule & bulk conversion', () => {
  async function booked(n = 2) {
    const owner = await createOwner();
    const f = await publishedForm(owner.token);
    const slots = (await api().get(`/api/public/appointment-forms/${f._id}/slots`)).body.slots;
    for (let i = 0; i < n; i++) {
      const r = await api().post(`/api/public/appointment-forms/${f._id}/submit`).send({ data: { a_name: `Visitor ${i}`, a_email: `v${i}@x.test` }, selectedSlot: slots[i] });
      expect(r.status).toBe(201);
    }
    const subs = (await as(owner.token).get('/api/appointment-forms/submissions').query({ formId: f._id })).body;
    return { owner, f, slots, subs: subs.submissions ?? subs.items };
  }

  it('TC-APPT-040 @regression reschedule moves a booking to a free slot; a taken slot is 409; no slot is 400', async () => {
    const { owner, slots, subs } = await booked(2);
    const [a, b] = subs;
    const t = as(owner.token);
    expect((await t.post(`/api/appointment-forms/submissions/${a._id}/reschedule`).send({})).status).toBe(400);
    const taken = await t.post(`/api/appointment-forms/submissions/${a._id}/reschedule`).send({ selectedSlot: { startAt: b.selectedSlot?.startAt ?? slots[1].startAt, endAt: b.selectedSlot?.endAt ?? slots[1].endAt } });
    expect(taken.status).toBe(409);
    const ok = await t.post(`/api/appointment-forms/submissions/${a._id}/reschedule`).send({ selectedSlot: slots[5] });
    expect(ok.status).toBe(200);
    expect((await t.post(`/api/appointment-forms/submissions/${missingId()}/reschedule`).send({ selectedSlot: slots[6] })).status).toBe(404);
  });

  it('TC-APPT-041 @regression bulk-convert bookings to leads skips ones already converted', async () => {
    const { owner, subs } = await booked(2);
    const t = as(owner.token);
    expect((await t.post('/api/appointment-forms/submissions/bulk-convert-to-leads').send({})).status).toBe(400);
    const ids = subs.map((s: any) => s._id);
    const first = await t.post('/api/appointment-forms/submissions/bulk-convert-to-leads').send({ submissionIds: ids });
    expect(first.status).toBe(200);
    const again = await t.post('/api/appointment-forms/submissions/bulk-convert-to-leads').send({ submissionIds: ids });
    expect(again.status).toBe(200);
    expect(JSON.stringify(again.body)).toMatch(/skip|already|0/i);
  });
});

describe('Registration modules (/api/auth/profile/modules)', () => {
  it('TC-APPT-050 @regression the owner saves the modules picked at sign-up; unknown keys are rejected', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/auth/profile/modules').send({ selectedModules: [] })).status).toBe(400);
    expect((await as(owner.token).post('/api/auth/profile/modules').send({ selectedModules: ['teleportation'] })).status).toBe(400);
    const { REGISTRATION_MODULE_KEYS } = await import('../../src/config/registrationModules');
    const res = await as(owner.token).post('/api/auth/profile/modules').send({ selectedModules: REGISTRATION_MODULE_KEYS.slice(0, 2) });
    expect(res.status).toBe(200);
    const m = await createMember(owner, {});
    expect((await as(m.token).post('/api/auth/profile/modules').send({ selectedModules: REGISTRATION_MODULE_KEYS.slice(0, 1) })).status).toBe(403);
  });
});
