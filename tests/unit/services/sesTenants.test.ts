/** services/sesTenants through services/emailProvider — each workspace sends under its own SES tenant, and a paused one stays paused. */
export {};
const api = jest.fn(); // every AWS call: (command name, input)
const cmd = (name: string) => class { name = name; constructor(public input: any) {} };
jest.mock('@aws-sdk/client-sesv2', () => ({
  SESv2Client: class { config = { region: async () => 'ap-south-1' }; send(c: any) { return api(c.name, c.input); } },
  SendEmailCommand: cmd('Send'), CreateTenantCommand: cmd('Create'), CreateTenantResourceAssociationCommand: cmd('Link'), GetTenantCommand: cmd('Get'),
}));
let docs: Record<string, any> = {};
jest.mock('../../../src/models/EmailTenant', () => ({ __esModule: true, default: {
  findOne: (f: any) => ({ lean: async () => docs[f.workspaceId] ?? null }),
  exists: async (f: any) => (docs[f.workspaceId]?.pausedAt ? { _id: 1 } : null),
  updateOne: async (f: any, u: any) => { docs[f.workspaceId] = { ...docs[f.workspaceId], ...u.$set }; },
  findOneAndUpdate: async (f: any, u: any) => { const d = docs[f.workspaceId]; if (!d || d.pausedAt) return null; docs[f.workspaceId] = { ...d, ...u.$set }; return d; },
} }));
const notify = jest.fn(async (..._a: any[]) => null); const alert = jest.fn(async (..._a: any[]) => undefined);
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: (...a: any[]) => notify(...a) }));
jest.mock('../../../src/services/payments/billingAlerts', () => ({ sendBillingAlert: (...a: any[]) => alert(...a) }));
const suppressionFor = jest.fn(async (..._a: any[]): Promise<string | null> => null);
jest.mock('../../../src/services/emailFeedback', () => ({ suppressionFor: (...a: any[]) => suppressionFor(...a) }));
const smtp = jest.fn(async (..._a: any[]) => ({ messageId: 'b', accepted: ['x'] }));
jest.mock('nodemailer', () => {
  const real = jest.requireActual('nodemailer');
  return { __esModule: true, default: { createTransport: (o: any) => (o.SES ? real.createTransport(o) : { sendMail: (...a: any[]) => smtp(...a) }) } };
});

const awsError = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const calls = (name: string) => api.mock.calls.filter((c) => c[0] === name).map((c) => c[1]);
const ENV = { EMAIL_DELIVERY_MODE: 'ses-brevo', EMAIL_FROM_ADDRESS: 'noreply@test.local', SES_REGION: 'ap-south-1', SES_CONFIGURATION_SET: 'set-1', SES_SNS_TOPIC_ARN: 'arn:aws:sns:ap-south-1:123:events', SES_TENANTS: 'true', BREVO_SMTP_LOGIN: 'l', BREVO_SMTP_KEY: 'k' };
const mail = { to: 'x@y.z', subject: 'Hi', html: 'h', workspaceId: 'w1', ref: 'r1' };

describe('SES tenants', () => {
  const saved: Record<string, string | undefined> = {};
  let send: (e: any) => Promise<any>;
  let status = 'ENABLED';
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
    docs = {}; status = 'ENABLED';
    api.mockReset().mockImplementation(async (name) => (name === 'Send' ? { MessageId: 'm' } : name === 'Get' ? { Tenant: { SendingStatus: status } } : {}));
    [notify, alert, smtp].forEach((f) => f.mockClear()); suppressionFor.mockReset().mockResolvedValue(null);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.resetModules();
    const p = require('../../../src/services/emailProvider').getEmailProvider();
    send = (e) => p.send(e);
  });
  afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  const failSend = (e: Error) => api.mockImplementation(async (name) => { if (name === 'Send') throw e; return name === 'Get' ? { Tenant: { SendingStatus: status } } : {}; });

  it('TC-UNIT-TENANT-001 the first email creates and links the tenant once, even for two emails at the same time', async () => {
    await Promise.all([send(mail), send(mail)]); await send(mail);
    expect(calls('Create')).toEqual([{ TenantName: 'ws-w1' }]);
    expect(calls('Link').map((l) => l.ResourceArn)).toEqual(['arn:aws:ses:ap-south-1:123:identity/test.local', 'arn:aws:ses:ap-south-1:123:configuration-set/set-1']);
    expect(calls('Send').map((s) => s.TenantName)).toEqual(['ws-w1', 'ws-w1', 'ws-w1']);
  });

  it('TC-UNIT-TENANT-002 a tenant that already exists in SES is fine', async () => {
    api.mockImplementation(async (name) => { if (name === 'Create' || name === 'Link') throw awsError('AlreadyExistsException', 400); return { MessageId: 'm' }; });
    await expect(send(mail)).resolves.toMatchObject({ provider: 'ses' });
  });

  it('TC-UNIT-TENANT-003 our own mail (codes, billing notices) uses no tenant', async () => {
    await send({ to: 'x@y.z', subject: 's', html: 'h', urgent: true }); await send({ ...mail, platform: true });
    expect(calls('Send').every((s) => !('TenantName' in s))).toBe(true);
    expect(calls('Create')).toHaveLength(0);
  });

  it('TC-UNIT-TENANT-004 the tenant cannot be created: goes through Brevo, never through SES without one', async () => {
    api.mockImplementation(async (name) => { if (name === 'Create') throw awsError('AccessDeniedException', 403); return { MessageId: 'm' }; });
    for (let i = 0; i < 6; i++) await expect(send(mail)).resolves.toMatchObject({ provider: 'brevo-smtp' });
    expect(calls('Send')).toHaveLength(0);
    // one workspace's setup problem does not switch SES off for others
    await expect(send({ ...mail, workspaceId: undefined })).resolves.toMatchObject({ provider: 'ses' });
  });

  it.each(['SendingPausedException', 'MessageRejected', 'BadRequestException'])('TC-UNIT-TENANT-005 paused workspace (%s): held, never sent through Brevo, people told once', async (name) => {
    await send(mail);
    status = 'DISABLED'; failSend(awsError(name, 400));
    for (let i = 0; i < 2; i++) await expect(send(mail)).rejects.toMatchObject({ name: 'SendingPausedException' });
    expect(smtp).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toMatchObject({ workspaceId: 'w1', baseRecipientIds: ['w1'], emailCopy: false });
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-TENANT-006 a paused workspace cannot use an SES outage to get out through Brevo; others can', async () => {
    docs.w1 = { resources: 'x', pausedAt: new Date() };
    failSend(awsError('ServiceUnavailable', 503));
    await expect(send(mail)).rejects.toMatchObject({ name: 'SendingPausedException' });
    await expect(send({ ...mail, workspaceId: 'w2' })).resolves.toMatchObject({ provider: 'brevo-smtp' });
  });

  it('TC-UNIT-TENANT-007 sending works again once SES lifts the pause', async () => {
    docs.w1 = { resources: '', pausedAt: new Date() };
    await send(mail);
    expect(docs.w1.pausedAt).toBeNull();
  });

  it('TC-UNIT-TENANT-008 an ordinary rejection in a healthy workspace is still just a rejection', async () => {
    failSend(awsError('MessageRejected', 400));
    await expect(send(mail)).rejects.toMatchObject({ name: 'PermanentEmailError' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('TC-UNIT-TENANT-009 a tenant deleted in AWS is set up again for the next email', async () => {
    await send(mail);
    failSend(awsError('NotFoundException', 404));
    await expect(send(mail)).resolves.toMatchObject({ provider: 'brevo-smtp' });
    api.mockImplementation(async () => ({ MessageId: 'm' }));
    await expect(send(mail)).resolves.toMatchObject({ provider: 'ses' });
    expect(calls('Create')).toHaveLength(2);
  });

  it('TC-UNIT-TENANT-010 emails a module sends directly respect the bounce and spam lists', async () => {
    suppressionFor.mockResolvedValue('This address bounced earlier.');
    const direct = { ...mail, ref: undefined, to: ' X@Y.z ' };
    await expect(send(direct)).rejects.toMatchObject({ name: 'SuppressedRecipientError', status: 422, responseCode: 550, message: expect.stringContaining('bounced earlier') });
    expect(suppressionFor).toHaveBeenCalledWith(expect.objectContaining({ toEmail: 'x@y.z', recipientModel: 'External' }));
    expect(calls('Send')).toHaveLength(0);
    suppressionFor.mockClear();
    await send(mail); await send({ ...direct, urgent: true }); // the queue already checked; codes are never blocked
    expect(suppressionFor).not.toHaveBeenCalled();
  });
});
