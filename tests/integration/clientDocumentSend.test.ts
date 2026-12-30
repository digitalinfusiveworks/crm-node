/**
 * Sending a contract to the client by email (client-documents /:id/send):
 * configuration checks, validation, development simulation, real delivery
 * through the (mocked) Brevo provider, SMTP rejection, and once-only sending.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';
import { sentMail, getBrevoEmailProvider } from '../mocks/emailProvider';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(119)]);
let seq = 0;
const idem = () => `send-${Date.now()}-${++seq}`;
const ENV = { ...process.env };
afterEach(() => { process.env.NODE_ENV = 'test'; for (const k of ['BREVO_SMTP_LOGIN', 'BREVO_SMTP_KEY', 'EMAIL_FROM_ADDRESS']) { if (ENV[k] === undefined) delete process.env[k]; else process.env[k] = ENV[k]; } });

async function draftWithOriginal() {
  const owner = await createOwner();
  const a = as(owner.token);
  const post = (u: string, b: any = {}) => a.post(u).set('Idempotency-Key', idem()).send(b);
  const c = await a.post('/api/clients').send({ companyName: 'Stark Industries', contactName: 'Pepper', contactEmail: 'pepper@stark.test' });
  const clientId = String(c.body.client?._id ?? c.body._id);
  let d = (await post('/api/client-documents', { clientId, title: 'MSA', category: 'Contract' })).body.document;
  const revs = (x: any) => ({ expectedDocumentRevision: x.revision, expectedVersionRevision: x.currentVersion.revision });
  const up = await post(`/api/client-documents/${d._id}/upload-url`, { role: 'original', fileName: 'msa.pdf', mimeType: 'application/pdf', sizeBytes: PDF.length, ...revs(d) });
  putFakeObject(up.body.key, PDF.length, 'application/pdf', PDF);
  expectStatus(await a.post(`/api/client-documents/${d._id}/files/${up.body.fileId}/confirm`).send({}), 200);
  d = (await a.get(`/api/client-documents/${d._id}`)).body.document;
  d = (await post(`/api/client-documents/${d._id}/files/${up.body.fileId}/attach`, { role: 'original', ...revs(d) })).body.document;
  const send = async (body: any = {}, key = idem()) => {
    const cur = (await a.get(`/api/client-documents/${d._id}`)).body.document;
    return a.post(`/api/client-documents/${d._id}/send`).set('Idempotency-Key', key).send({ recipient: 'pepper@stark.test', replyTo: 'sales@acme.test', versionId: cur.currentVersion._id, ...revs(cur), ...body });
  };
  return { a, d, send };
}

const enableSmtp = () => Object.assign(process.env, { NODE_ENV: 'production', BREVO_SMTP_LOGIN: 'login', BREVO_SMTP_KEY: 'key', EMAIL_FROM_ADDRESS: 'docs@cubigent.com' });

describe('Client documents — send by email', () => {
  it('TC-CDOC-030 @regression without SMTP configured sending is a 503 EMAIL_NOT_CONFIGURED', async () => {
    const { send } = await draftWithOriginal();
    const r = await send();
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('EMAIL_NOT_CONFIGURED');
  });

  it.each([
    ['a bad recipient', { recipient: 'nope' }, 400],
    ['a noreply reply-to', { replyTo: 'no-reply@acme.test' }, 400],
    ['a stale revision', { expectedDocumentRevision: 999 }, 409],
  ])('TC-CDOC-031 @regression sending with %s is refused', async (_l, patch, status) => {
    const { send } = await draftWithOriginal();
    expect((await send(patch)).status).toBe(status);
  });

  it('TC-CDOC-032 @smoke production: the PDF is emailed via Brevo, the version becomes Sent and cannot be sent again', async () => {
    const { a, d, send } = await draftWithOriginal();
    enableSmtp();
    const brevo = (getBrevoEmailProvider as jest.Mock).getMockImplementation();
    (getBrevoEmailProvider as jest.Mock).mockImplementation(() => ({ ...brevo!(), name: 'brevo-smtp' }));
    try {
      const r = await send();
      expectStatus(r, 200);
      expect(r.body.document.currentVersion.executionStatus).toBe('Sent');
      const mail = sentMail[sentMail.length - 1];
      expect(mail.to).toBe('pepper@stark.test');
      expect(mail.subject).toMatch(/Please review and sign: MSA/);
      expect(mail.attachments![0]).toMatchObject({ filename: 'msa.pdf' });
      expect((await send()).body.code).toBe('ALREADY_SENT');
      const act = await a.get(`/api/client-documents/${d._id}/activity`);
      expect(act.body.activity.map((e: any) => e.action)).toContain('email-sent');
    } finally {
      (getBrevoEmailProvider as jest.Mock).mockImplementation(brevo!);
    }
  });

  it('TC-CDOC-033 @regression production without the Brevo provider is refused; an SMTP rejection marks the send FAILED', async () => {
    const { send } = await draftWithOriginal();
    enableSmtp();
    expect((await send()).body.code).toBe('EMAIL_NOT_CONFIGURED'); // the active provider is not brevo-smtp
    const brevo = (getBrevoEmailProvider as jest.Mock).getMockImplementation();
    (getBrevoEmailProvider as jest.Mock).mockImplementation(() => ({ name: 'brevo-smtp', send: jest.fn().mockRejectedValue(Object.assign(new Error('550 mailbox unavailable'), { responseCode: 550 })) }));
    try {
      const r = await send();
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('EMAIL_REJECTED');
      (getBrevoEmailProvider as jest.Mock).mockImplementation(() => ({ name: 'brevo-smtp', send: jest.fn().mockRejectedValue(new Error('socket hang up')) }));
      const again = await send();
      expect(again.status).toBe(503);
      expect(again.body.code).toBe('DELIVERY_UNCERTAIN');
      expect((await send()).body.code).toBe('DELIVERY_UNCERTAIN'); // locked until checked
    } finally {
      (getBrevoEmailProvider as jest.Mock).mockImplementation(brevo!);
    }
  });

  it('TC-CDOC-034 @regression development mode simulates the send without emailing', async () => {
    const { send } = await draftWithOriginal();
    const before = sentMail.length;
    process.env.NODE_ENV = 'development';
    const key = idem();
    const r = await send({}, key);
    expectStatus(r, 200);
    expect(sentMail.length).toBe(before);
    expect(r.body.document.currentVersion.emailDispatch?.state ?? 'SIMULATED').toBe('SIMULATED');
    process.env.NODE_ENV = 'test';
    expect((await send()).body.code).toBe('SIMULATED_VERSION');
  });
});
