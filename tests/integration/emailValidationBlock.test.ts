/**
 * The 30-day "likely undeliverable" block, against a real database.
 */
import { as } from '../helpers/api';
import { createOwner } from '../helpers/factories';
import AutomationSuppression from '../../src/models/AutomationSuppression';
import EmailSuppression from '../../src/models/EmailSuppression';
import { addUnsubscribe, handleMailEvent, suppressionFor } from '../../src/services/emailFeedback';
import { isEmailSuppressed } from '../../src/services/automation/delivery';

const B = '/api/crm-automation';
const email = 'gone@example.com';
const setup = async (at = new Date()) => {
  const owner = await createOwner();
  const ws = String((owner as any).user?._id ?? (owner as any)._id);
  await AutomationSuppression.init();
  const drop = () => handleMailEvent({ kind: 'validation', messageId: 'm', workspaceId: ws, addresses: [email], at: at.toISOString() }, 'ses');
  await drop();
  const t = as(owner.token);
  const list = async () => (await t.get(`${B}/suppressions?page=1&limit=10`).expect(200)).body;
  const blocked = () => suppressionFor({ toEmail: email, workspaceId: ws as any, recipientModel: 'External', emailType: 'finance.invoice' });
  return { ws, t, list, blocked, drop };
};

describe('TC-AUTO-VALID-001 the temporary block', () => {
  it('is listed with its end date, blocks every email from that workspace only, and can be removed', async () => {
    const { t, list, blocked, drop } = await setup();
    await drop(); // SNS can deliver twice
    const items = (await list()).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ address: email, reason: 'validation' });
    expect(Math.round((Date.parse(items[0].expiresAt) - Date.now()) / 86_400_000)).toBe(30);
    expect(await blocked()).toMatch(/blocked until/);
    expect(await EmailSuppression.countDocuments()).toBe(0);
    await t.delete(`${B}/suppressions/${items[0].id}`).expect(200);
    expect(await blocked()).toBeNull();
  });

  it('stops counting once it has expired, and a new verdict blocks again', async () => {
    const { ws, list, blocked } = await setup(new Date(Date.now() - 31 * 86_400_000));
    expect((await list()).items).toHaveLength(0);
    expect(await blocked()).toBeNull();
    expect(await isEmailSuppressed(ws, email)).toBe(false);
    await handleMailEvent({ kind: 'validation', messageId: 'n', workspaceId: ws, addresses: [email] }, 'ses');
    expect(await blocked()).toMatch(/blocked until/);
  });

  it('is not an opt-out, but an unsubscribe or a manual add makes it permanent', async () => {
    const { ws, t, list } = await setup();
    expect(await isEmailSuppressed(ws, email)).toBe(true);
    expect(await isEmailSuppressed(ws, email, { optOutOnly: true })).toBe(false);
    await t.post(`${B}/suppressions`).send({ email }).expect(201);
    expect((await list()).items[0]).toMatchObject({ reason: 'manual', expiresAt: null });
    await AutomationSuppression.updateOne({ workspaceId: ws, address: email }, { $set: { reason: 'validation', expiresAt: new Date(Date.now() + 1000) } });
    await addUnsubscribe({ workspaceId: ws, channel: 'email', address: email }, { source: 'unsubscribe link' });
    expect((await list()).items[0]).toMatchObject({ reason: 'unsubscribe', expiresAt: null });
  });
});
