import mongoose from 'mongoose';
import Form from '../../../src/models/Form';
import FormSubmission from '../../../src/models/FormSubmission';
import AppointmentForm from '../../../src/models/AppointmentForm';
import AppointmentSubmission from '../../../src/models/AppointmentSubmission';
import { submitPublic as submitForm } from '../../../src/controllers/forms';
import { submitPublic as submitAppointment } from '../../../src/controllers/appointmentForms';

function call(handler: (req: any, res: any) => Promise<void>, body: any) {
  const req: any = { params: { id: new mongoose.Types.ObjectId().toString() }, body, headers: {}, ip: '127.0.0.1' };
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return handler(req, res).then(() => res);
}

const openForm = { fields: [], workspaceId: new mongoose.Types.ObjectId(), creatorId: new mongoose.Types.ObjectId(), stats: { submissions: 0 }, save: jest.fn() };

describe('public submit endpoints refuse hostile field names (CVE-2026-125117 class)', () => {
  beforeEach(() => {
    jest.spyOn(Form, 'findOne').mockResolvedValue(openForm as any);
    jest.spyOn(AppointmentForm, 'findOne').mockResolvedValue(openForm as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['toString', '{"toString":{"call":1}}'],
    ['constructor', '{"constructor":{"prototype":{"x":1}}}'],
    ['__proto__', '{"__proto__":{"isAdmin":true}}'],
    ['dotted path', '{"meta.toString.call":1}'],
    ['nested', '{"a":[{"valueOf":1}]}'],
  ])('TC-PUBSUB-001 @regression form submit rejects a "%s" key with 400 and stores nothing', async (_n, json) => {
    const create = jest.spyOn(FormSubmission, 'create').mockResolvedValue({} as any);
    const res = await call(submitForm, { data: JSON.parse(json) });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/not allowed/i);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['toString', '{"toString":{"call":1}}'],
    ['__proto__', '{"__proto__":{"isAdmin":true}}'],
    ['dotted path', '{"meta.toString.call":1}'],
  ])('TC-PUBSUB-002 @regression appointment submit rejects a "%s" key with 400 and stores nothing', async (_n, json) => {
    const create = jest.spyOn(AppointmentSubmission, 'create').mockResolvedValue({} as any);
    const res = await call(submitAppointment, { data: JSON.parse(json), selectedSlot: { startAt: new Date(), endAt: new Date() } });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/not allowed/i);
    expect(create).not.toHaveBeenCalled();
  });

  it('TC-PUBSUB-003 @smoke a normal form submission still reaches storage', async () => {
    const create = jest.spyOn(FormSubmission, 'create').mockRejectedValue(new Error('stop here'));
    const data = { f_abc: 'Asha', f_phone: '9876543210', f_phone__countryIso: 'IN' };
    const res = await call(submitForm, { data });
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0] as any)[0].data).toEqual(data);
    expect(res.statusCode).toBe(500); // our injected "stop here" error, i.e. the guard let it through
  });

  it('TC-PUBSUB-004 @regression a missing/non-object body is still a 400 "Missing submission data"', async () => {
    const res = await call(submitForm, { data: 'nope' });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('Missing submission data');
  });
});
