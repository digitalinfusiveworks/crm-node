/**
 * services/emailProvider — provider selection and Brevo SMTP hardening.
 */
const sendMail = jest.fn();
const createTransport = jest.fn(() => ({ sendMail }));
jest.mock('nodemailer', () => ({ __esModule: true, default: { createTransport: (...a: any[]) => (createTransport as any)(...a) } }));

function load() {
  jest.resetModules();
  return require('../../../src/services/emailProvider') as typeof import('../../../src/services/emailProvider');
}

describe('services/emailProvider', () => {
  beforeEach(() => {
    sendMail.mockReset().mockResolvedValue({ messageId: '<abc@brevo>', accepted: ['x@y.z'] });
    createTransport.mockClear();
    Object.assign(process.env, { BREVO_SMTP_LOGIN: 'l', BREVO_SMTP_KEY: 'k', EMAIL_FROM_ADDRESS: 'noreply@test.local', EMAIL_FROM_NAME: 'KF', BREVO_SMTP_PORT: '587' });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => { process.env.EMAIL_DELIVERY_MODE = 'log'; process.env.NODE_ENV = 'test'; });

  it('TC-UNIT-EMAILP-001 non-production defaults to the log provider (never sends)', async () => {
    delete process.env.EMAIL_DELIVERY_MODE;
    const p = load().getEmailProvider();
    expect(p.name).toBe('log');
    await expect(p.send({ to: 'a@b.c', subject: 's', html: 'h' })).resolves.toEqual({ messageId: expect.stringMatching(/^log-/) });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('TC-UNIT-EMAILP-002 production defaults to Brevo SMTP; provider is a singleton', () => {
    delete process.env.EMAIL_DELIVERY_MODE;
    process.env.NODE_ENV = 'production';
    const mod = load();
    expect(mod.getEmailProvider().name).toBe('brevo-smtp');
    expect(mod.getEmailProvider()).toBe(mod.getEmailProvider());
  });

  it('TC-UNIT-EMAILP-003 Brevo send: from header, header-injection-safe names & subject, text fallback', async () => {
    process.env.EMAIL_DELIVERY_MODE = 'smtp';
    const p = load().getEmailProvider();
    const res = await p.send({ to: 'x@y.z', toName: 'Bob\r\nBcc: evil@x', fromName: 'Ac"me<>', subject: 'Hi\r\nBcc: evil@x', html: '<b>Hello</b>' });
    const mail = sendMail.mock.calls[0][0];
    expect(mail.from).toBe('"Acme" <noreply@test.local>');
    expect(mail.to).toEqual({ name: 'BobBcc: evil@x', address: 'x@y.z' });
    expect(mail.subject).toBe('Hi Bcc: evil@x');
    expect(mail.text).toBe('Hello');
    expect(res.messageId).toBe('<abc@brevo>');
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 587, secure: false }));
  });

  it('TC-UNIT-EMAILP-004 5xx responses are permanent (no retry), 535 auth errors are not', async () => {
    process.env.EMAIL_DELIVERY_MODE = 'smtp';
    const mod = load();
    const p = mod.getEmailProvider();
    sendMail.mockRejectedValueOnce(Object.assign(new Error('mailbox unavailable'), { responseCode: 550 }));
    await expect(p.send({ to: 'x@y.z', subject: 's', html: 'h' })).rejects.toBeInstanceOf(mod.PermanentEmailError);
    sendMail.mockRejectedValueOnce(Object.assign(new Error('auth failed'), { responseCode: 535 }));
    await expect(p.send({ to: 'x@y.z', subject: 's', html: 'h' })).rejects.not.toBeInstanceOf(mod.PermanentEmailError);
  });

  it('TC-UNIT-EMAILP-005 a recipient rejected by the relay is a permanent failure', async () => {
    process.env.EMAIL_DELIVERY_MODE = 'smtp';
    const mod = load();
    sendMail.mockResolvedValueOnce({ messageId: 'x', accepted: [] });
    await expect(mod.getEmailProvider().send({ to: 'x@y.z', subject: 's', html: 'h' })).rejects.toBeInstanceOf(mod.PermanentEmailError);
  });

  it('TC-UNIT-EMAILP-006 missing SMTP credentials / sender fail loudly', async () => {
    process.env.EMAIL_DELIVERY_MODE = 'smtp';
    delete process.env.EMAIL_FROM_ADDRESS;
    await expect(load().getEmailProvider().send({ to: 'x', subject: 's', html: 'h' })).rejects.toThrow('EMAIL_FROM_ADDRESS must be set');
    process.env.EMAIL_FROM_ADDRESS = 'noreply@test.local';
    delete process.env.BREVO_SMTP_KEY;
    await expect(load().getEmailProvider().send({ to: 'x', subject: 's', html: 'h' })).rejects.toThrow('BREVO_SMTP_LOGIN and BREVO_SMTP_KEY must be set');
  });
});
