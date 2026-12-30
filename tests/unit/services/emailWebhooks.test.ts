/** routes/emailWebhooks + services/emailFeedback — only genuine provider events count, and each is safe to receive twice. */
const validate = jest.fn();
jest.mock('sns-validator', () => class { validate(raw: string, cb: any) { validate(raw, cb); } });

const WS = '65f0000000000000000000aa'; const ID = '65f000000000000000000001';
const outboxUpdate = jest.fn(async (..._a: any[]) => ({})); const supUpdate = jest.fn(async (..._a: any[]) => ({})); const autoUpdate = jest.fn(async (..._a: any[]) => ({}));
const supExists = jest.fn(async (..._a: any[]): Promise<any> => null); const autoFind = jest.fn((..._a: any[]): any => null);
const accepted = jest.fn(async (..._a: any[]) => undefined); const settled = jest.fn(async (..._a: any[]) => undefined);
const chain = (v: any) => ({ select: () => ({ lean: async () => v }) });
jest.mock('../../../src/models/EmailOutbox', () => ({ __esModule: true, default: { updateOne: (...a: any[]) => outboxUpdate(...a), findById: () => chain({ workspaceId: WS }) } }));
jest.mock('../../../src/models/EmailSuppression', () => ({ __esModule: true, default: { updateOne: (...a: any[]) => supUpdate(...a), exists: (...a: any[]) => supExists(...a) } }));
jest.mock('../../../src/models/AutomationSuppression', () => ({ __esModule: true, default: { updateOne: (...a: any[]) => autoUpdate(...a), findOne: (...a: any[]) => chain(autoFind(...a)) } }));
jest.mock('../../../src/services/emailSettlement', () => ({ recordSesAccepted: (...a: any[]) => accepted(...a) }));
jest.mock('../../../src/services/automation/inbound', () => ({ onEmailSettled: (...a: any[]) => settled(...a) }));

import express from 'express';
import request from 'supertest';
import routes from '../../../src/routes/emailWebhooks';
import { suppressionFor } from '../../../src/services/emailFeedback';

const TOPIC = 'arn:aws:sns:ap-south-1:1:ses-events-prod'; const TOKEN = 't'.repeat(32);
const app = express(); app.use('/api/webhooks', routes); app.use(express.json());
const mail = { messageId: 'm1', tags: { outboxId: [ID], workspaceId: [WS] } };
const ses = (event: any, over: any = {}) => request(app).post('/api/webhooks/ses').set('Content-Type', 'text/plain; charset=UTF-8')
  .send(JSON.stringify({ Type: 'Notification', TopicArn: TOPIC, Message: typeof event === 'string' ? event : JSON.stringify(event), ...over }));
const brevo = (event: any, auth = `Bearer ${TOKEN}`) => request(app).post('/api/webhooks/brevo').set('Authorization', auth).send(event);
const custom = `outboxId=${ID}&workspaceId=${WS}`;

describe('email provider webhooks', () => {
  beforeEach(() => {
    Object.assign(process.env, { SES_SNS_TOPIC_ARN: TOPIC, BREVO_WEBHOOK_TOKEN: TOKEN });
    validate.mockReset().mockImplementation((raw, cb) => cb(null, JSON.parse(raw)));
    [outboxUpdate, supUpdate, autoUpdate, accepted, settled].forEach((f) => f.mockClear());
    supExists.mockReset().mockResolvedValue(null); autoFind.mockReset().mockReturnValue(null);
    jest.spyOn(console, 'error').mockImplementation(() => undefined); jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  const nothingWritten = () => [outboxUpdate, supUpdate, autoUpdate, accepted].forEach((f) => expect(f).not.toHaveBeenCalled());

  it('TC-UNIT-EMAILH-001 a forged signature or another topic is refused', async () => {
    validate.mockImplementationOnce((_r, cb) => cb(new Error('The message signature is invalid.')));
    expect((await ses({ eventType: 'Bounce' })).status).toBe(403);
    expect((await ses({ eventType: 'Bounce' }, { TopicArn: 'arn:aws:sns:ap-south-1:2:other' })).status).toBe(403);
    delete process.env.SES_SNS_TOPIC_ARN;
    expect((await ses({ eventType: 'Bounce' })).status).toBe(403);
    nothingWritten();
  });

  it('TC-UNIT-EMAILH-002 our own trouble asks SNS to try again (500)', async () => {
    validate.mockImplementationOnce((_r, cb) => cb(new Error('Certificate could not be retrieved')));
    expect((await ses({ eventType: 'Send', mail })).status).toBe(500);
    supUpdate.mockRejectedValueOnce(new Error('db down'));
    expect((await ses({ eventType: 'Bounce', mail, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'a@b.co' }] } })).status).toBe(500);
  });

  it('TC-UNIT-EMAILH-003 confirms the subscription only at a real SNS address', async () => {
    const f = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as any);
    expect((await ses('x', { Type: 'SubscriptionConfirmation', SubscribeURL: 'https://evil.test/' })).status).toBe(403);
    expect(f).not.toHaveBeenCalled();
    expect((await ses('x', { Type: 'SubscriptionConfirmation', SubscribeURL: 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription' })).status).toBe(200);
    expect(f).toHaveBeenCalledTimes(1);
    f.mockRestore();
  });

  it('TC-UNIT-EMAILH-004 Send confirms the email; the plain-text test message is accepted and ignored', async () => {
    expect((await ses({ eventType: 'Send', mail })).status).toBe(200);
    expect(accepted).toHaveBeenCalledWith(ID, 'm1');
    expect((await ses('Successfully validated SNS topic')).status).toBe(200);
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-EMAILH-005 a permanent bounce blocks the address everywhere; a temporary one does nothing', async () => {
    await ses({ eventType: 'Bounce', mail, bounce: { bounceType: 'Transient', bouncedRecipients: [{ emailAddress: 'a@b.co' }] } });
    nothingWritten();
    expect((await ses({ eventType: 'Bounce', mail, bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'A@b.co' }] } })).status).toBe(200);
    expect(supUpdate).toHaveBeenCalledWith({ address: 'a@b.co' }, { $setOnInsert: { reason: 'bounce', provider: 'ses', detail: 'General' } }, { upsert: true });
    expect(settled).toHaveBeenCalledWith(ID, 'failed', expect.any(Object));
    expect(autoUpdate).not.toHaveBeenCalled();
  });

  it('TC-UNIT-EMAILH-006 a complaint blocks the person for that workspace only', async () => {
    await ses({ eventType: 'Complaint', mail, complaint: { complainedRecipients: [{ emailAddress: 'a@b.co' }] } });
    expect(autoUpdate).toHaveBeenCalledWith(expect.objectContaining({ address: 'a@b.co', channel: 'email' }), { $set: { reason: 'complaint', source: 'ses complaint', expiresAt: null } }, { upsert: true });
    expect(String(autoUpdate.mock.calls[0][0].workspaceId)).toBe(WS);
    expect(supUpdate).not.toHaveBeenCalled();
  });

  it('TC-UNIT-EMAILH-007 a complaint about our own platform email blocks nobody', async () => {
    await ses({ eventType: 'Complaint', mail: { messageId: 'm', tags: {} }, complaint: { complainedRecipients: [{ emailAddress: 'a@b.co' }] } });
    nothingWritten();
  });

  it('TC-UNIT-EMAILH-008 Brevo needs the token, and a token must be configured', async () => {
    const e = { event: 'hard_bounce', email: 'a@b.co' };
    expect((await brevo(e, 'Bearer wrong')).status).toBe(403);
    expect((await brevo(e, '')).status).toBe(403);
    process.env.BREVO_WEBHOOK_TOKEN = '';
    expect((await brevo(e, 'Bearer ')).status).toBe(403);
    nothingWritten();
  });

  it('TC-UNIT-EMAILH-009 Brevo events write to the same lists', async () => {
    expect((await brevo([{ event: 'hard_bounce', email: 'A@b.co', reason: 'no such user' }, { event: 'spam', email: 'c@d.co', 'X-Mailin-custom': custom }, { event: 'opened', email: 'z@z.co' }])).status).toBe(200);
    expect(supUpdate).toHaveBeenCalledWith({ address: 'a@b.co' }, { $setOnInsert: { reason: 'bounce', provider: 'brevo', detail: 'no such user' } }, { upsert: true });
    expect(autoUpdate).toHaveBeenCalledTimes(1);
    expect(autoUpdate.mock.calls[0][0].address).toBe('c@d.co');
    expect((await request(app).post('/api/webhooks/brevo').set('Authorization', `Bearer ${TOKEN}`).set('Content-Type', 'application/json').send('{bad')).status).toBe(400);
  });

  it('TC-UNIT-EMAILH-010 what is checked before sending', async () => {
    const row = (o: any = {}) => ({ toEmail: 'a@b.co', workspaceId: WS, recipientModel: 'External', emailType: 'finance.invoice', ...o }) as any;
    const reasons = () => autoFind.mock.calls.map((c) => c[0].reason).find((r) => r.$in).$in;
    expect(await suppressionFor(row())).toBeNull();
    expect(reasons()).toEqual(['bounce', 'complaint']); // an unsubscribe does not stop an invoice
    autoFind.mockClear();
    await suppressionFor(row({ emailType: 'automation.message' }));
    expect(reasons()).toContain('unsubscribe');
    autoFind.mockClear();
    await suppressionFor(row({ recipientModel: 'TeamMember' }));
    expect(autoFind.mock.calls.map((c) => c[0].reason)).toEqual(['validation']); // only the undeliverable block applies to the team
    autoFind.mockReturnValueOnce(null).mockReturnValueOnce({ reason: 'complaint' });
    expect(await suppressionFor(row())).toMatch(/spam/);
    supExists.mockResolvedValueOnce({ _id: 1 });
    expect(await suppressionFor(row({ recipientModel: 'TeamMember' }))).toMatch(/bounced/);
  });

  const dropped = { eventType: 'Bounce', mail, bounce: { bounceType: 'Permanent', bounceSubType: 'EmailValidationSuppressed', timestamp: '2026-12-29T10:00:00.000Z', bouncedRecipients: [{ emailAddress: 'A@b.co' }] } };

  it('TC-UNIT-EMAILH-011 an Auto Validation drop blocks for one workspace for 30 days, never globally', async () => {
    expect((await ses(dropped)).status).toBe(200);
    expect(supUpdate).not.toHaveBeenCalled();
    expect(autoUpdate).toHaveBeenCalledWith(expect.objectContaining({ address: 'a@b.co' }), { $setOnInsert: { reason: 'validation', source: 'Amazon SES address check', expiresAt: new Date('2027-01-28T10:00:00.000Z') } }, { upsert: true });
    expect(outboxUpdate).toHaveBeenCalledWith({ _id: ID, bouncedAt: null }, { $set: { bouncedAt: expect.any(Date), lastError: expect.stringMatching(/undeliverable/) } });
    expect(settled).toHaveBeenCalledWith(ID, 'failed', expect.anything());
  });

  it('TC-UNIT-EMAILH-012 an unsubscribe replaces a temporary block', async () => {
    autoUpdate.mockResolvedValueOnce({ upsertedCount: 0 });
    await brevo({ event: 'unsubscribed', email: 'a@b.co', 'X-Mailin-custom': custom });
    expect(autoUpdate).toHaveBeenCalledWith(expect.objectContaining({ reason: 'validation' }), { $set: expect.objectContaining({ reason: 'unsubscribe', expiresAt: null }) });
  });

  it('TC-UNIT-EMAILH-013 a blocked address is refused with its end date, except for platform notices', async () => {
    const row = (o: any = {}) => ({ toEmail: 'a@b.co', workspaceId: WS, recipientModel: 'External', emailType: 'finance.invoice', ...o }) as any;
    autoFind.mockReturnValueOnce({ expiresAt: new Date('2027-01-28T10:00:00.000Z') });
    expect(await suppressionFor(row())).toMatch(/blocked until 28 Jan 2027/);
    autoFind.mockClear();
    await suppressionFor(row({ platform: true }));
    expect(autoFind.mock.calls.map((c) => c[0].reason)).not.toContain('validation');
  });
});
