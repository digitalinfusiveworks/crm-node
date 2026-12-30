import crypto from 'crypto';
import { Request } from 'express';
import { Types } from 'mongoose';
import Client from '../../models/Client';
import FinanceReminder from '../../models/FinanceReminder';
import Invoice, { InvoiceStatus } from '../../models/Invoice';
import EmailOutbox, { financeReminderIndexFields, financeReminderIndexOptions, IEmailOutbox } from '../../models/EmailOutbox';
import User from '../../models/User';
import { escapeHtmlText, paragraphHtml, renderEmailLayout, isHttpUrl } from '../emailLayout';
import { collectibleStatuses, FinanceError, financeActor, financeKey } from './ledger';

export const FINANCE_REMINDER_EMAIL = 'finance.payment_reminder';
let reminderIndex: Promise<string> | undefined;

const active = (invoice: { status: InvoiceStatus; amountDue: number } | null) => invoice &&
  (collectibleStatuses as readonly string[]).includes(invoice.status) && invoice.amountDue > 0;

async function reminderContent(workspaceId: Types.ObjectId, invoiceId: Types.ObjectId) {
  const invoice = await Invoice.findOne({ _id: invoiceId, workspaceId })
    .select('invoiceNumber clientId status amountDue dueDate currency publicToken').lean();
  if (!invoice) throw new FinanceError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
  if (!active(invoice)) throw new FinanceError(409, 'INVOICE_NOT_COLLECTIBLE', 'This invoice has no collectible balance.');
  const [client, owner] = await Promise.all([
    Client.findOne({ _id: invoice.clientId, workspaceId, isDeleted: { $ne: true } })
      .select('companyName contactEmail contactName').lean(),
    User.findById(workspaceId).select('company name').lean(),
  ]);
  const toEmail = client?.contactEmail?.trim().toLowerCase() || '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
    throw new FinanceError(422, 'MISSING_EMAIL', 'Add a valid contact email to this client first.');
  }
  const baseUrl = (process.env.PUBLIC_APP_URL || process.env.CLIENT_URL || '').replace(/\/+$/, '');
  if (!isHttpUrl(baseUrl)) throw new FinanceError(503, 'PUBLIC_URL_MISSING', 'Configure the public CRM URL before sending invoice reminders.');
  const url = `${baseUrl}/public/invoice/${encodeURIComponent(invoice.publicToken)}`;
  const brandName = owner?.company?.name || owner?.name || 'Your workspace';
  const toName = client?.contactName || client?.companyName || '';
  const subject = `Payment reminder for invoice ${invoice.invoiceNumber}`;
  const currency = /^[A-Z]{3}$/.test(invoice.currency) ? invoice.currency : 'INR';
  const amount = new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(invoice.amountDue);
  const date = invoice.dueDate.toISOString().slice(0, 10);
  const message = `Invoice ${invoice.invoiceNumber} has ${amount} outstanding. Due date ${date}.`;
  const html = renderEmailLayout({ brandName, external: true, title: subject,
    bodyHtml: paragraphHtml(escapeHtmlText(`Hello ${toName || 'there'},`)) + paragraphHtml(escapeHtmlText(message)),
    cta: { url, text: 'View invoice' },
  });
  return { invoice, toEmail, toName, brandName, subject, html, text: `${message}\n${url}` };
}

export async function queueFinanceReminder(req: Request, invoiceId: Types.ObjectId) {
  const { workspaceId, actorId } = financeActor(req);
  const key = financeKey(req) || crypto.randomUUID();
  const requestHash = crypto.createHash('sha256').update(JSON.stringify([workspaceId, invoiceId, key])).digest('hex');
  const id = new Types.ObjectId(requestHash.slice(0, 24));
  const existing = await FinanceReminder.findOne({ _id: id, workspaceId, invoiceId }).lean();
  const outbox = existing && await EmailOutbox.findOne({ _id: id, workspaceId }).select('status').lean();
  if (existing && (outbox || existing.status !== 'pending')) return { _id: id, status: outbox?.status || existing.status };
  const activeFilter = { workspaceId, emailType: FINANCE_REMINDER_EMAIL, entityId: String(invoiceId),
    status: { $in: ['queued', 'sending'] as ('queued' | 'sending')[] } };
  const findActive = () => EmailOutbox.findOne(activeFilter).select('status').lean();
  const activeReminder = await findActive();
  if (activeReminder) return { _id: activeReminder._id, status: activeReminder.status, alreadyQueued: true };
  reminderIndex ??= EmailOutbox.collection.createIndex(financeReminderIndexFields, financeReminderIndexOptions)
    .catch(error => { reminderIndex = undefined; throw error; });
  await reminderIndex;
  const data = await reminderContent(workspaceId, invoiceId);
  const audit = await FinanceReminder.findOneAndUpdate(
    { _id: id },
    { $setOnInsert: {
      workspaceId, invoiceId, clientId: data.invoice.clientId, invoiceNumber: data.invoice.invoiceNumber,
      toEmail: data.toEmail, toName: data.toName, createdBy: actorId, requestHash, status: 'pending',
      dueDate: data.invoice.dueDate,
    } },
    { upsert: true, returnDocument: 'after' },
  );
  if (!audit || audit.requestHash !== requestHash || audit.toEmail !== data.toEmail || +audit.dueDate !== +data.invoice.dueDate) {
    throw new FinanceError(409, 'REMINDER_CHANGED', 'Invoice details changed. Review the invoice and queue a new reminder.');
  }
  try {
    const queued = await EmailOutbox.findOneAndUpdate(
      { _id: id },
      { $setOnInsert: {
        workspaceId, category: 'finance', emailType: FINANCE_REMINDER_EMAIL, module: 'finance',
        entityId: String(invoiceId), event: 'payment_reminder', recipientModel: 'External', toEmail: data.toEmail,
        toName: data.toName, fromName: data.brandName, subject: data.subject, html: data.html, text: data.text,
        status: 'queued', creditStatus: 'free', dedupeKey: `finance:reminder:${id}`,
        financeReminderScope: `${workspaceId}:${invoiceId}`,
      } },
      { upsert: true, returnDocument: 'after' },
    );
    await FinanceReminder.updateOne({ _id: id, workspaceId, status: 'pending' }, { $set: { status: 'queued' } });
    return { _id: id, status: queued?.status || 'queued' };
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const other = await findActive();
    if (!other) throw error;
    if (!other._id.equals(id)) await FinanceReminder.deleteOne({ _id: id, workspaceId, status: 'pending' });
    return { _id: other._id, status: other.status, alreadyQueued: true };
  }
}

export async function prepareFinanceReminder(row: IEmailOutbox) {
  if (row.emailType !== FINANCE_REMINDER_EMAIL) return true;
  const reminder = await FinanceReminder.findOne({ _id: row._id, workspaceId: row.workspaceId }).lean();
  let reason = '';
  if (!reminder) reason = 'Reminder request is unavailable.';
  else {
    try {
      const data = await reminderContent(reminder.workspaceId, reminder.invoiceId);
      if (+data.invoice.dueDate !== +reminder.dueDate || data.toEmail !== reminder.toEmail) {
        reason = 'Invoice due date or recipient changed before delivery.';
      } else {
        row.html = data.html;
        row.text = data.text;
        return true;
      }
    } catch (error) {
      if (!(error instanceof FinanceError)) throw error;
      reason = error.message;
    }
  }
  const cancelled = await EmailOutbox.updateOne({ _id: row._id, status: 'sending', attempts: row.attempts },
    { $set: { status: 'cancelled', cancelReason: reason, lockedAt: null } });
  if (cancelled.modifiedCount) await trackFinanceReminder(row, 'cancelled', reason);
  return false;
}

export async function trackFinanceReminder(row: IEmailOutbox, status: 'sent' | 'failed' | 'cancelled', error?: string, provider?: string) {
  if (row.emailType !== FINANCE_REMINDER_EMAIL) return;
  try {
    await FinanceReminder.updateOne({ _id: row._id, workspaceId: row.workspaceId }, {
      $set: { status, ...(provider ? { deliveryProvider: provider } : {}), ...(error ? { lastError: error } : {}), ...(status === 'sent' ? { sentAt: new Date() } : {}) },
    });
  } catch (err) { console.error('[finance] Could not mirror reminder status into finance history', err); }
}
