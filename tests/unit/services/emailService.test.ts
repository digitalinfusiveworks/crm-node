/**
 * services/emailService — system emails (OTP, welcome) go through the
 * configured provider and are always logged to EmailOutbox (OTP bodies redacted).
 */
const send = jest.fn();
const outboxCreate = jest.fn();
const findOne = jest.fn();

jest.mock('../../../src/services/emailProvider', () => ({ getEmailProvider: () => ({ name: 'fake', send }) }));
jest.mock('../../../src/models/EmailOutbox', () => ({ __esModule: true, default: { create: (...a: any[]) => outboxCreate(...a) } }));
jest.mock('../../../src/models/User', () => ({
  __esModule: true,
  default: { findOne: (...a: any[]) => ({ select: () => ({ lean: () => findOne(...a) }) }) },
}));

import { sendOtpEmail, sendWelcomeEmail } from '../../../src/services/emailService';

describe('services/emailService', () => {
  beforeEach(() => {
    send.mockReset().mockResolvedValue({ messageId: 'm-1' });
    outboxCreate.mockReset().mockResolvedValue({});
    findOne.mockReset().mockResolvedValue({ _id: 'u1', name: 'Riya' });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('TC-UNIT-EMAIL-001 verify-email OTP: subject, code and expiry in the body', async () => {
    await sendOtpEmail('a@b.com', '123456', 'verify-email', 10);
    const mail = send.mock.calls[0][0];
    expect(mail).toMatchObject({ to: 'a@b.com', subject: 'Verify your email — Cubigent CRM' });
    expect(mail.html).toContain('123456');
    expect(mail.html).toContain('expires in 10 minutes');
  });

  it('TC-UNIT-EMAIL-002 reset-password OTP uses reset copy', async () => {
    await sendOtpEmail('a@b.com', '654321', 'reset-password', 10);
    expect(send.mock.calls[0][0].subject).toBe('Reset your password — Cubigent CRM');
    expect(outboxCreate.mock.calls[0][0].emailType).toBe('system.resetPassword');
  });

  it('TC-UNIT-EMAIL-003 OTP emails are logged with the body redacted', async () => {
    await sendOtpEmail('A@B.com', '123456', 'verify-email', 10);
    expect(findOne).toHaveBeenCalledWith({ email: 'a@b.com' });
    expect(outboxCreate.mock.calls[0][0]).toMatchObject({
      emailType: 'system.verifyEmail', status: 'sent', html: null, bodyRedacted: true,
      providerMessageId: 'm-1', recipientId: 'u1', creditStatus: 'free',
    });
  });

  it('TC-UNIT-EMAIL-004 welcome email escapes the user name (no HTML injection) and keeps the body', async () => {
    await sendWelcomeEmail('a@b.com', '<script>x</script>');
    const html = send.mock.calls[0][0].html;
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(outboxCreate.mock.calls[0][0]).toMatchObject({ emailType: 'system.welcome', bodyRedacted: false, html: expect.any(String) });
  });

  it('TC-UNIT-EMAIL-005 a provider failure is logged as failed and never thrown to the caller', async () => {
    send.mockRejectedValueOnce(new Error('SMTP down'));
    await expect(sendWelcomeEmail('a@b.com', 'A')).resolves.toBe(false);
    expect(outboxCreate.mock.calls[0][0]).toMatchObject({ status: 'failed', lastError: 'SMTP down', sentAt: null });
  });

  it('TC-UNIT-EMAIL-006 an outbox write failure never breaks the auth flow', async () => {
    outboxCreate.mockRejectedValueOnce(new Error('db down'));
    await expect(sendOtpEmail('a@b.com', '1', 'verify-email', 10)).resolves.toBeUndefined();
  });

  it('TC-UNIT-EMAIL-008 codes are sent as urgent, the welcome email is not', async () => {
    await sendOtpEmail('a@b.com', '1', 'verify-email', 10);
    await sendWelcomeEmail('a@b.com', 'A');
    expect(send.mock.calls.map((c) => c[0].urgent)).toEqual([true, false]);
  });

  it('TC-UNIT-EMAIL-009 the log records the provider that really sent it', async () => {
    send.mockResolvedValueOnce({ messageId: 'm-2', provider: 'brevo-smtp' });
    await sendOtpEmail('a@b.com', '1', 'verify-email', 10);
    expect(outboxCreate.mock.calls[0][0].provider).toBe('brevo-smtp');
  });

  it('TC-UNIT-EMAIL-007 unknown recipients are still logged (no workspace)', async () => {
    findOne.mockResolvedValueOnce(null);
    await sendOtpEmail('new@b.com', '1', 'verify-email', 10);
    expect(outboxCreate.mock.calls[0][0]).toMatchObject({ workspaceId: null, recipientModel: null, toEmail: 'new@b.com' });
  });
});
