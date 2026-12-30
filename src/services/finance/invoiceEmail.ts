import crypto from 'node:crypto';
import { Types } from 'mongoose';
import Invoice from '../../models/Invoice';
import Client from '../../models/Client';
import User from '../../models/User';
import EmailOutbox, { IEmailOutbox } from '../../models/EmailOutbox';
import { escapeHtmlText, isHttpUrl, paragraphHtml, renderEmailLayout } from '../emailLayout';

export const INVOICE_EMAIL = 'finance.invoice_issued';
export const invoiceEmailStatuses = ['Sent', 'Viewed', 'Partially Paid', 'Overdue', 'Paid'] as const;
type PublishedInvoice = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  clientId: Types.ObjectId;
  invoiceNumber: string;
  publicToken: string;
};

const emailKey = (invoice: PublishedInvoice) => `finance:invoice-issued:${invoice.workspaceId}:${invoice._id}`;
const rowId = (invoice: PublishedInvoice) => new Types.ObjectId(crypto.createHash('sha256').update(emailKey(invoice)).digest('hex').slice(0, 24));

function emailStatus(row?: { status: string; provider?: string | null; lastError?: string | null; cancelReason?: string | null } | null) {
  return row ? {
    status: row.status === 'sent' && row.provider === 'log' ? 'logged' : row.status,
    explanation: row.cancelReason || row.lastError || undefined,
  } : undefined;
}

export async function invoiceEmailDelivery(invoice: PublishedInvoice) {
  const row = await EmailOutbox.findOne({ _id: rowId(invoice), workspaceId: invoice.workspaceId })
    .select('status provider lastError cancelReason').lean();
  return emailStatus(row);
}

export async function queueInvoiceEmail(invoice: PublishedInvoice) {
  const filter = { _id: rowId(invoice), workspaceId: invoice.workspaceId };
  const existing = await EmailOutbox.findOne(filter).select('status provider lastError cancelReason').lean();
  const retryable = existing && (['failed', 'cancelled'].includes(existing.status) ||
    (existing.status === 'sent' && existing.provider === 'log'));
  if (existing && !retryable) return emailStatus(existing);
  const [client, owner] = await Promise.all([
    Client.findOne({ _id: invoice.clientId, workspaceId: invoice.workspaceId, isDeleted: { $ne: true } })
      .select('companyName contactName contactEmail').lean(),
    User.findById(invoice.workspaceId).select('company name').lean(),
  ]);
  const toEmail = client?.contactEmail?.trim().toLowerCase() || '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
    return { status: 'skipped', explanation: 'Add a valid contact email to the client, then choose Email invoice.' };
  }
  const baseUrl = (process.env.PUBLIC_APP_URL || process.env.CLIENT_URL || '').replace(/\/+$/, '');
  if (!isHttpUrl(baseUrl)) {
    return { status: 'skipped', explanation: 'Configure the public CRM URL, then choose Email invoice.' };
  }
  const url = `${baseUrl}/public/invoice/${encodeURIComponent(invoice.publicToken)}`;
  const toName = client?.contactName || client?.companyName || '';
  const fromName = owner?.company?.name || owner?.name || 'Your workspace';
  const subject = `Invoice ${invoice.invoiceNumber}`;
  const message = `Invoice ${invoice.invoiceNumber} from ${fromName} is available to view.`;
  const html = renderEmailLayout({
    brandName: fromName, external: true, title: subject,
    bodyHtml: paragraphHtml(escapeHtmlText(`Hello ${toName || 'there'},`)) + paragraphHtml(escapeHtmlText(message)),
    cta: { url, text: 'View invoice' },
  });
  const delivery = { toEmail, toName, fromName, subject, html, text: `${message}\n${url}`, status: 'queued' as const };
  try {
    if (retryable) {
      await EmailOutbox.updateOne({ ...filter, status: existing.status, provider: existing.provider || null }, {
        $set: { ...delivery, attempts: 0, nextAttemptAt: new Date(), lockedAt: null, lastError: null,
          cancelReason: null, provider: null, providerMessageId: null, sentAt: null, bodyRedacted: false },
      });
    } else {
      await EmailOutbox.updateOne(filter, { $setOnInsert: {
        ...delivery, category: 'finance', emailType: INVOICE_EMAIL, module: 'finance', event: 'invoice_issued',
        entityId: String(invoice._id), recipientModel: 'External', creditStatus: 'free', dedupeKey: emailKey(invoice),
      } }, { upsert: true });
    }
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  return invoiceEmailDelivery(invoice);
}

export async function prepareInvoiceEmail(row: IEmailOutbox) {
  if (row.emailType !== INVOICE_EMAIL) return true;
  const invoice = await Invoice.findOne({ _id: row.entityId, workspaceId: row.workspaceId, status: { $in: invoiceEmailStatuses } })
    .select('clientId').lean();
  const client = invoice && await Client.findOne({ _id: invoice.clientId, workspaceId: row.workspaceId, isDeleted: { $ne: true } })
    .select('contactEmail').lean();
  if (client?.contactEmail?.trim().toLowerCase() === row.toEmail) return true;
  await EmailOutbox.updateOne({ _id: row._id, status: 'sending', attempts: row.attempts }, {
    $set: { status: 'cancelled', lockedAt: null, cancelReason: 'The invoice is closed or the recipient changed before delivery.' },
  });
  return false;
}
