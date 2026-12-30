/** Email verification without a database: models, credits and AWS are stubbed. */
import { SESv2Client } from '@aws-sdk/client-sesv2';
import EmailSuppression from '../../src/models/EmailSuppression';
import EmailVerification from '../../src/models/EmailVerification';
import * as credits from '../../src/services/emailCreditService';
import { toVerdict, verifyEmail, warningFor } from '../../src/services/emailVerificationService';

jest.mock('../../src/services/emailCreditService', () => ({
  reserveCredits: jest.fn(), consumeVerificationCredits: jest.fn(), releaseCredits: jest.fn(),
}));

const answer = (v: string, evaluations: object = {}) => ({ MailboxValidation: { IsValid: { ConfidenceVerdict: v }, Evaluations: evaluations } });

describe('Email verification rules', () => {
  let send: jest.SpyInstance; const reserve = jest.mocked(credits.reserveCredits);
  const consume = jest.mocked(credits.consumeVerificationCredits);
  const release = jest.mocked(credits.releaseCredits);

  beforeEach(() => {
    process.env.EMAIL_VERIFICATION_ENABLED = 'true';
    jest.spyOn(EmailSuppression, 'exists').mockResolvedValue(null as never);
    jest.spyOn(EmailVerification, 'findOne').mockReturnValue({ lean: async () => null } as never);
    jest.spyOn(EmailVerification, 'updateOne').mockResolvedValue({} as never);
    jest.clearAllMocks();
    reserve.mockResolvedValue(true);
    send = jest.spyOn(SESv2Client.prototype, 'send').mockImplementation(async () => answer('LOW') as never);
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.EMAIL_VERIFICATION_ENABLED; });

  it('TC-EMV-101 maps the AWS verdict and flags @smoke', () => {
    expect(toVerdict(answer('HIGH').MailboxValidation)?.status).toBe('deliverable');
    expect(toVerdict(answer('MEDIUM').MailboxValidation)?.status).toBe('risky');
    const temp = toVerdict(answer('HIGH', { IsDisposable: { ConfidenceVerdict: 'HIGH' } }).MailboxValidation)!;
    expect(temp.disposable).toBe(true);
    expect(warningFor(temp)).toMatch(/disposable/);
    expect(toVerdict({})).toBeNull();
  });

  it('TC-EMV-102 charges one credit for a real check, and two parallel requests share it @regression', async () => {
    const [a, b] = await Promise.all([verifyEmail('w1', 'X@Example.com'), verifyEmail('w1', 'x@example.com')]);
    expect(a).toMatchObject({ email: 'x@example.com', status: 'undeliverable', creditsUsed: 1 });
    expect(b).toEqual(a);
    expect(send).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledWith('w1', 1);
  });

  it('TC-EMV-103 returns unknown and gives the credit back when AWS fails @regression', async () => {
    send.mockImplementation(async () => { throw new Error('boom'); });
    expect(await verifyEmail('w1', 'a@example.com')).toMatchObject({ status: 'unknown', reason: 'unavailable', creditsUsed: 0 });
    expect(release).toHaveBeenCalledWith('w1', 1);
    expect(consume).not.toHaveBeenCalled();
  });

  it('TC-EMV-104 does not call AWS without credits, when off, or for bad syntax @regression', async () => {
    reserve.mockResolvedValue(false);
    expect(await verifyEmail('w1', 'a@example.com')).toMatchObject({ status: 'unknown', reason: 'insufficient_credits' });
    process.env.EMAIL_VERIFICATION_ENABLED = 'false';
    expect(await verifyEmail('w1', 'b@example.com')).toMatchObject({ status: 'unknown', reason: 'disabled' });
    expect((await verifyEmail('w1', 'nope')).status).toBe('undeliverable');
    expect(send).not.toHaveBeenCalled();
  });
});
