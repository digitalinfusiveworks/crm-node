/** Email verification: verdict mapping, caching, credits, and the API. AWS is stubbed. */
import { SESv2Client } from '@aws-sdk/client-sesv2';
import EmailCreditLedger from '../../src/models/EmailCreditLedger';
import EmailSuppression from '../../src/models/EmailSuppression';
import { getCreditSummary } from '../../src/services/emailCreditService';
import { verifyEmail } from '../../src/services/emailVerificationService';
import { api, as } from '../helpers/api';
import { createOwner } from '../helpers/factories';

const answer = (v: string) => ({ MailboxValidation: { IsValid: { ConfidenceVerdict: v }, Evaluations: {} } });

describe('Email verification', () => {
  let send: jest.SpyInstance;
  beforeEach(() => {
    process.env.EMAIL_VERIFICATION_ENABLED = 'true';
    send = jest.spyOn(SESv2Client.prototype, 'send').mockImplementation(async () => answer('LOW') as never);
  });
  afterEach(() => { send.mockRestore(); delete process.env.EMAIL_VERIFICATION_ENABLED; });

  it('TC-EMV-001 asks AWS once, charges one credit and then answers from the cache @smoke', async () => {
    const owner = await createOwner();
    const first = await as(owner.token).post('/api/email-verification/verify').send({ email: 'Nobody@Example.com' });
    expect(first.status).toBe(200);
    expect(first.body.result).toMatchObject({ email: 'nobody@example.com', status: 'undeliverable', creditsUsed: 1 });
    expect(first.body.result.warning).toBeTruthy();
    const second = await verifyEmail(owner.id, 'nobody@example.com');
    expect(second).toMatchObject({ status: 'undeliverable', creditsUsed: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await getCreditSummary(owner.id)).usedCredits).toBe(1);
    expect(await EmailCreditLedger.countDocuments({ workspaceId: owner.id, type: 'EMAIL_VERIFICATION' })).toBe(1);
  });

  it('TC-EMV-002 gives the credit back when AWS fails @regression', async () => {
    const owner = await createOwner();
    send.mockImplementation(async () => { throw new Error('boom'); });
    expect(await verifyEmail(owner.id, 'a@example.com')).toMatchObject({ status: 'unknown', reason: 'unavailable', creditsUsed: 0 });
    const s = await getCreditSummary(owner.id);
    expect([s.usedCredits, s.reservedCredits]).toEqual([0, 0]);
  });

  it('TC-EMV-003 does not call AWS for bad syntax, known bounces or when switched off @regression', async () => {
    const owner = await createOwner();
    await EmailSuppression.create({ address: 'gone@example.com' });
    expect((await verifyEmail(owner.id, 'not-an-email')).status).toBe('undeliverable');
    expect((await verifyEmail(owner.id, 'gone@example.com')).status).toBe('undeliverable');
    process.env.EMAIL_VERIFICATION_ENABLED = 'false';
    expect(await verifyEmail(owner.id, 'new@example.com')).toMatchObject({ status: 'unknown', reason: 'disabled' });
    expect(send).not.toHaveBeenCalled();
  });

  it('TC-EMV-004 refuses anonymous callers @regression', async () => {
    expect((await api().post('/api/email-verification/verify').send({ email: 'a@example.com' })).status).toBe(401);
  });
});
