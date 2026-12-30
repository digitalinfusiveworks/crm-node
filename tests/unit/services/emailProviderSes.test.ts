/**
 * services/emailProvider — Amazon SES provider and the automatic switch to Brevo.
 * Only the AWS client is faked: nodemailer builds the real message, so headers are checked for real.
 */
const sesSend = jest.fn();
const sesClient = jest.fn();
jest.mock('@aws-sdk/client-sesv2', () => ({
  SESv2Client: class { config = { region: async () => 'ap-south-1' }; constructor(o: any) { sesClient(o); } send(c: any) { return sesSend(c.input); } },
  SendEmailCommand: class { constructor(public input: any) {} },
}));

export {}; // makes this file a module, so its helpers don't clash with emailProvider.test.ts

type Mod = typeof import('../../../src/services/emailProvider');
function load(): Mod {
  jest.resetModules();
  return require('../../../src/services/emailProvider');
}

const awsError = (name: string, status: number, message = name) => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
const mail = { to: 'x@y.z', subject: 'Hi', html: '<b>Hello</b>' };
const ENV_KEYS = ['EMAIL_DELIVERY_MODE', 'EMAIL_FROM_ADDRESS', 'EMAIL_FROM_NAME', 'SES_REGION', 'SES_CONFIGURATION_SET', 'SES_VALIDATION_CONFIGURATION_SET', 'SES_EVENT_ENV'];

describe('services/emailProvider (SES)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, { EMAIL_DELIVERY_MODE: 'ses', EMAIL_FROM_ADDRESS: 'noreply@test.local', EMAIL_FROM_NAME: 'KF', SES_REGION: 'ap-south-1', SES_CONFIGURATION_SET: 'set-1', SES_EVENT_ENV: 'test' });
    delete process.env.SES_VALIDATION_CONFIGURATION_SET;
    sesSend.mockReset().mockResolvedValue({ MessageId: 'ses-1' });
    sesClient.mockClear();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    jest.restoreAllMocks();
  });

  it('TC-UNIT-EMAILSES-001 sends with sender name, reply-to, configuration set and tags', async () => {
    const p = load().getEmailProvider();
    const res = await p.send({ ...mail, fromName: 'Ravi from Ac"me\r\n', replyTo: 'ravi@acme.com', ref: 'o1', workspaceId: 'w1', headers: { 'List-Unsubscribe': '<https://x.test/u>' } });
    expect(p.name).toBe('ses');
    expect(res).toEqual({ messageId: 'ses-1', provider: 'ses' });
    const input = sesSend.mock.calls[0][0];
    expect(input).toMatchObject({ ConfigurationSetName: 'set-1', Destination: { ToAddresses: ['x@y.z'] } });
    expect(input.EmailTags).toEqual([{ Name: 'env', Value: 'test' }, { Name: 'outboxId', Value: 'o1' }, { Name: 'workspaceId', Value: 'w1' }]);
    expect(input).not.toHaveProperty('TenantName'); // tenants are off unless SES_TENANTS=true
    const raw = input.Content.Raw.Data.toString();
    expect(raw).toMatch(/^From: "?Ravi from Acme"? <noreply@test\.local>/m);
    expect(raw).toMatch(/^Reply-To: ravi@acme\.com/m);
    expect(raw).toMatch(/^List-Unsubscribe: <https:\/\/x\.test\/u>/m);
  });

  it('TC-UNIT-EMAILSES-005 only workspace email goes through the Auto Validation set; codes and platform mail do not', async () => {
    process.env.SES_VALIDATION_CONFIGURATION_SET = 'set-checked';
    const p = load().getEmailProvider();
    for (const extra of [{ workspaceId: 'w1', ref: 'o1' }, {}, { urgent: true }, { workspaceId: 'w1', ref: 'o2', platform: true }]) await p.send({ ...mail, ...extra });
    expect(sesSend.mock.calls.map((c: any) => c[0].ConfigurationSetName)).toEqual(['set-checked', 'set-1', 'set-1', 'set-1']);
  });

  it('TC-UNIT-EMAILSES-002 the SDK never retries by itself (a retry could send twice)', async () => {
    await load().getEmailProvider().send(mail);
    expect(sesClient).toHaveBeenCalledWith(expect.objectContaining({ region: 'ap-south-1', maxAttempts: 1 }));
  });

  it('TC-UNIT-EMAILSES-003 a missing sender address fails loudly', async () => {
    delete process.env.EMAIL_FROM_ADDRESS;
    await expect(load().getEmailProvider().send(mail)).rejects.toThrow('EMAIL_FROM_ADDRESS must be set');
  });

  it.each([
    ['rejected content', awsError('MessageRejected', 400), 'PermanentEmailError'],
    ['bad request', awsError('BadRequestException', 400), 'PermanentEmailError'],
    ['unverified identity', awsError('MessageRejected', 400, 'Email address is not verified.'), 'ProviderUnavailableError'],
    ['no permission', awsError('AccessDeniedException', 403), 'ProviderUnavailableError'],
    ['outage', awsError('ServiceUnavailable', 503), 'ProviderUnavailableError'],
    ['cannot reach AWS', Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }), 'ProviderUnavailableError'],
    ['no connection in time', awsError('TimeoutError', 0, 'the request socket did not establish a connection with the server'), 'ProviderUnavailableError'],
    ['no answer in time', awsError('TimeoutError', 0, 'a request has exceeded the configured 15000 ms requestTimeout'), 'UncertainEmailError'],
    ['connection dropped', Object.assign(new Error('reset'), { code: 'ECONNRESET' }), 'UncertainEmailError'],
    ['throttled', awsError('TooManyRequestsException', 429), 'TooManyRequestsException'],
    ['sending paused', awsError('SendingPausedException', 400), 'SendingPausedException'],
  ])('TC-UNIT-EMAILSES-004 %s is classified correctly', async (_label, err, expected) => {
    sesSend.mockRejectedValueOnce(err);
    await expect(load().getEmailProvider().send(mail)).rejects.toMatchObject({ name: expected });
  });

  it('TC-UNIT-EMAILSES-005 mode ses-brevo selects the failover provider', () => {
    process.env.EMAIL_DELIVERY_MODE = 'ses-brevo';
    expect(load().getEmailProvider().name).toBe('ses+brevo');
  });

  describe('failover', () => {
    const setup = () => {
      const m = load();
      const primary = { name: 'ses', send: jest.fn().mockResolvedValue({ messageId: 's', provider: 'ses' }) };
      const backup = { name: 'brevo-smtp', send: jest.fn().mockResolvedValue({ messageId: 'b' }) };
      return { m, primary, backup, p: new m.FailoverProvider(primary, backup) };
    };

    it('TC-UNIT-EMAILSES-006 a healthy SES never touches Brevo', async () => {
      const { p, backup } = setup();
      await expect(p.send(mail)).resolves.toMatchObject({ provider: 'ses' });
      expect(backup.send).not.toHaveBeenCalled();
    });

    it('TC-UNIT-EMAILSES-007 SES down: the same email goes through Brevo and says so', async () => {
      const { m, p, primary, backup } = setup();
      primary.send.mockRejectedValueOnce(new m.ProviderUnavailableError('down'));
      await expect(p.send(mail)).resolves.toEqual({ messageId: 'b', provider: 'brevo-smtp' });
      expect(backup.send).toHaveBeenCalledWith(mail);
    });

    it('TC-UNIT-EMAILSES-008 a rejected email is never retried on Brevo, even when urgent', async () => {
      const { m, p, primary, backup } = setup();
      primary.send.mockRejectedValue(new m.PermanentEmailError('no'));
      await expect(p.send({ ...mail, urgent: true })).rejects.toBeInstanceOf(m.PermanentEmailError);
      expect(backup.send).not.toHaveBeenCalled();
    });

    it('TC-UNIT-EMAILSES-009 no answer / paused: workspace mail is not resent, an urgent code is', async () => {
      const { m, p, primary, backup } = setup();
      for (const err of [new m.UncertainEmailError('?'), Object.assign(new Error('paused'), { name: 'SendingPausedException' })]) {
        backup.send.mockClear();
        primary.send.mockRejectedValue(err);
        await expect(p.send(mail)).rejects.toBe(err);
        expect(backup.send).not.toHaveBeenCalled();
        await expect(p.send({ ...mail, urgent: true })).resolves.toMatchObject({ provider: 'brevo-smtp' });
      }
    });

    it('TC-UNIT-EMAILSES-010 after 5 failures SES is skipped for a minute, then tried again', async () => {
      const { m, p, primary } = setup();
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      primary.send.mockRejectedValue(new m.ProviderUnavailableError('down'));
      for (let i = 0; i < 5; i++) await p.send(mail);
      primary.send.mockReset().mockResolvedValue({ messageId: 's', provider: 'ses' });
      await expect(p.send(mail)).resolves.toMatchObject({ provider: 'brevo-smtp' });
      expect(primary.send).not.toHaveBeenCalled();
      now.mockReturnValue(1_060_001);
      await expect(p.send(mail)).resolves.toMatchObject({ provider: 'ses' });
    });
  });
});
