/**
 * jobs/emailOutboxWorker + services/emailSettlement — an email is never sent twice
 * and its credit is used once, whoever learns first that SES accepted it.
 * EmailOutbox is a small in-memory stand-in that applies the real filters.
 */
let rows: any[] = [];
const get = (r: any, k: string) => r[k] ?? null;
const matches = (r: any, f: any): boolean => Object.entries(f).every(([k, v]: [string, any]) => {
  if (k === '$or') return v.some((x: any) => matches(r, x));
  if (k === '_id') return String(r._id) === String(v);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('$lte' in v) return get(r, k) !== null && r[k] <= v.$lte;
    if ('$in' in v) return v.$in.includes(get(r, k));
    throw new Error(`filter not supported: ${JSON.stringify(v)}`);
  }
  return get(r, k) === v;
});
const apply = (r: any, u: any) => {
  Object.assign(r, u.$set || {});
  for (const [k, n] of Object.entries(u.$inc || {})) r[k] = (r[k] || 0) + (n as number);
};
const model = {
  findOne: jest.fn(async (f: any) => { const r = rows.find((x) => matches(x, f)); return r ? { ...r } : null; }),
  findOneAndUpdate: jest.fn(async (f: any, u: any, o: any = {}) => {
    const r = rows.find((x) => matches(x, f));
    if (!r) return null;
    const before = { ...r };
    apply(r, u);
    return o.returnDocument === 'after' ? { ...r } : before;
  }),
  updateOne: jest.fn(async (f: any, u: any) => { const r = rows.find((x) => matches(x, f)); if (r) apply(r, u); return { modifiedCount: r ? 1 : 0 }; }),
};
const send = jest.fn();
const consumeCredit = jest.fn(async (..._a: any[]) => undefined);
const releaseCredit = jest.fn(async (..._a: any[]) => undefined);
const onEmailSettled = jest.fn(async (..._a: any[]) => undefined);

jest.mock('../../../src/models/EmailOutbox', () => ({ __esModule: true, default: {
  findOne: (...a: any[]) => (model.findOne as any)(...a), findOneAndUpdate: (...a: any[]) => (model.findOneAndUpdate as any)(...a), updateOne: (...a: any[]) => (model.updateOne as any)(...a),
} }));
jest.mock('../../../src/services/emailProvider', () => ({
  ...jest.requireActual('../../../src/services/emailProvider'), getEmailProvider: () => ({ name: 'ses+brevo', send }),
}));
const suppressionFor = jest.fn(async (..._a: any[]): Promise<string | null> => null);
jest.mock('../../../src/services/emailFeedback', () => ({ suppressionFor: (...a: any[]) => suppressionFor(...a) }));
jest.mock('../../../src/services/emailCreditService', () => ({ consumeCredit: (...a: any[]) => consumeCredit(...a), releaseCredit: (...a: any[]) => releaseCredit(...a) }));
jest.mock('../../../src/services/automation/inbound', () => ({ onEmailSettled: (...a: any[]) => onEmailSettled(...a) }));
jest.mock('../../../src/services/finance/invoiceEmail', () => ({ prepareInvoiceEmail: async () => true }));
jest.mock('../../../src/services/finance/reminders', () => ({ prepareFinanceReminder: async () => true, trackFinanceReminder: async () => undefined }));
jest.mock('../../../src/services/errorLogService', () => ({ withJobLogging: (_n: string, f: any) => f }));

import { processEmailOutboxBatch } from '../../../src/jobs/emailOutboxWorker';
import { BlockedContentError, PermanentEmailError, UncertainEmailError } from '../../../src/services/emailProvider';
import { recordSesAccepted } from '../../../src/services/emailSettlement';

const ID = '65f000000000000000000001';
const WS = '65f0000000000000000000aa';
const MIN = 60_000;
let clock: number;

describe('jobs/emailOutboxWorker', () => {
  beforeEach(() => {
    clock = Date.parse('2026-12-23T00:00:00Z');
    jest.useFakeTimers({ now: clock });
    rows = [{ _id: ID, workspaceId: WS, category: 'automation', emailType: 'automation.message', toEmail: 'x@y.z', subject: 's', html: 'h', status: 'queued', attempts: 0, nextAttemptAt: new Date(clock), createdAt: new Date(clock), creditStatus: 'reserved' }];
    send.mockReset().mockResolvedValue({ messageId: 'm1', provider: 'ses' });
    [consumeCredit, releaseCredit, onEmailSettled].forEach((f) => f.mockClear());
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.useRealTimers());
  const later = async (ms: number) => { clock += ms; jest.setSystemTime(clock); await processEmailOutboxBatch(); };

  it('TC-UNIT-EMAILW-001 sends with the row id and workspace, logs the real provider, uses one credit', async () => {
    send.mockResolvedValueOnce({ messageId: 'b1', provider: 'brevo-smtp' });
    await later(0);
    expect(send.mock.calls[0][0]).toMatchObject({ ref: ID, workspaceId: WS });
    expect(rows[0]).toMatchObject({ status: 'sent', provider: 'brevo-smtp', providerMessageId: 'b1', creditStatus: 'consumed' });
    expect(consumeCredit).toHaveBeenCalledTimes(1);
    expect(onEmailSettled).toHaveBeenCalledWith(ID, 'sent');
  });

  it('TC-UNIT-EMAILW-002 no answer, then the Send event arrives: marked sent, never resent', async () => {
    send.mockRejectedValueOnce(new UncertainEmailError('timeout'));
    await later(0);
    expect(rows[0]).toMatchObject({ status: 'queued', uncertainAt: expect.any(Date) });
    await later(14 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    await recordSesAccepted(ID, 'm9');
    await recordSesAccepted(ID, 'm9'); // SNS may deliver twice
    await later(60 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: 'sent', provider: 'ses', providerMessageId: 'm9', creditStatus: 'consumed' });
    expect(consumeCredit).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-EMAILW-003 the Send event arrives while the worker is still waiting: settled at once', async () => {
    send.mockImplementationOnce(async () => { await recordSesAccepted(ID, 'm9'); throw new UncertainEmailError('timeout'); });
    await later(0);
    await later(60 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: 'sent', providerMessageId: 'm9' });
    expect(consumeCredit).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-EMAILW-004 a normal answer plus its Send event still uses one credit', async () => {
    send.mockImplementationOnce(async () => { await recordSesAccepted(ID, 'm1'); return { messageId: 'm1', provider: 'ses' }; });
    await later(0);
    await recordSesAccepted(ID, 'm1');
    expect(rows[0].status).toBe('sent');
    expect(consumeCredit).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-EMAILW-005 no event within 15 minutes: sent again', async () => {
    send.mockRejectedValueOnce(new UncertainEmailError('timeout'));
    await later(0);
    await later(15 * MIN);
    expect(send).toHaveBeenCalledTimes(2);
    expect(rows[0]).toMatchObject({ status: 'sent', uncertainAt: null });
  });

  it('TC-UNIT-EMAILW-006 the process died after SES accepted: the stuck row is settled, not resent', async () => {
    Object.assign(rows[0], { status: 'sending', attempts: 1, lockedAt: new Date(clock), acceptedMessageId: 'm9' });
    await later(6 * MIN);
    expect(send).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: 'sent', providerMessageId: 'm9' });
  });

  it('TC-UNIT-EMAILW-007 sending paused: held hourly without using attempts, fails after a day and returns the credit', async () => {
    send.mockRejectedValue(Object.assign(new Error('paused'), { name: 'SendingPausedException' }));
    await later(0);
    for (let i = 0; i < 5; i++) await later(60 * MIN);
    expect(rows[0]).toMatchObject({ status: 'queued', attempts: 0 });
    expect(releaseCredit).not.toHaveBeenCalled();
    await later(20 * 60 * MIN); await later(MIN); await later(5 * MIN);
    expect(rows[0]).toMatchObject({ status: 'failed', creditStatus: 'released' });
    expect(releaseCredit).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-EMAILW-008 ordinary failures keep the 1 and 5 minute retries, then fail', async () => {
    send.mockRejectedValue(new Error('SMTP down'));
    await later(0);
    await later(59_000); expect(send).toHaveBeenCalledTimes(1);
    await later(1_000); expect(send).toHaveBeenCalledTimes(2);
    await later(5 * MIN); expect(send).toHaveBeenCalledTimes(3);
    expect(rows[0]).toMatchObject({ status: 'failed', creditStatus: 'released' });
    expect(onEmailSettled).toHaveBeenCalledWith(ID, 'failed', { error: 'SMTP down' });
  });

  it('TC-UNIT-EMAILW-009 a rejected email fails at once', async () => {
    send.mockRejectedValue(new PermanentEmailError('no'));
    await later(0);
    expect(rows[0]).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('TC-UNIT-EMAILW-011 a blocked address is cancelled before sending and the credit goes back', async () => {
    suppressionFor.mockResolvedValueOnce('This address bounced earlier.');
    await later(0);
    expect(send).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: 'cancelled', cancelReason: 'suppressed', creditStatus: 'released', lastError: 'This address bounced earlier.' });
    expect(releaseCredit).toHaveBeenCalledTimes(1);
    expect(consumeCredit).not.toHaveBeenCalled();
  });

  it('TC-UNIT-EMAILW-012 a blocked word cancels the email at once: no retry, credit back, automation log told', async () => {
    send.mockRejectedValue(new BlockedContentError('badword'));
    await later(0);
    await later(60 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: 'cancelled', cancelReason: 'blocked_content', creditStatus: 'released' });
    expect(rows[0].lastError).toContain('badword');
    expect(releaseCredit).toHaveBeenCalledTimes(1);
    expect(onEmailSettled).toHaveBeenCalledWith(ID, 'failed', { error: expect.stringContaining('badword') });
  });

  it('TC-UNIT-EMAILW-013 one-click unsubscribe headers only for emails with a secure unsubscribe link', async () => {
    rows[0].unsubscribeUrl = 'https://api.test/u?t=abc.def';
    await later(0);
    expect(send.mock.calls[0][0].headers).toEqual({ 'List-Unsubscribe': '<https://api.test/u?t=abc.def>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    for (const url of [null, 'http://api.test/u', 'https://api.test/u>\r\nBcc: x@y.z']) {
      send.mockClear();
      Object.assign(rows[0], { status: 'queued', unsubscribeUrl: url });
      await later(0);
      expect(send.mock.calls[0][0].headers).toBeUndefined();
    }
  });

  it('TC-UNIT-EMAILW-010 a bad outbox id in an event is ignored', async () => {
    await expect(recordSesAccepted('nonsense', 'm')).resolves.toBeUndefined();
    expect(rows[0].status).toBe('queued');
  });
});
