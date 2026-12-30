import { BankDecision } from '../../models/Banking';
import { BankingBusyError, withBankingLock } from './bankingLock';
import crypto from 'crypto';
import { Request } from 'express';
import { Types } from 'mongoose';
import Invoice, { InvoiceStatus } from '../../models/Invoice';
import Payment, { PAYMENT_METHODS, PaymentMethod } from '../../models/Payment';
import { CURRENCIES } from '../../models/User';
import { financeCalendar } from './dates';

export class FinanceError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const invalid = (message: string) => new FinanceError(422, 'INVALID_PAYMENT_DATA', message);
const missingInvoice = () => new FinanceError(404, 'INVOICE_NOT_FOUND', 'Invoice not found');
const conflict = (message: string) => new FinanceError(409, 'FINANCE_CONFLICT', message);
export const collectibleStatuses = ['Sent', 'Viewed', 'Partially Paid', 'Overdue'] as const;
export const financeId = (value: unknown) => typeof value === 'string' && /^[a-fA-F0-9]{24}$/.test(value)
  ? new Types.ObjectId(value) : null;

export interface LedgerEntry {
  _id: Types.ObjectId;
  kind: 'receipt' | 'void' | 'refund_request' | 'refund_rejected' | 'refund';
  amountMinor: number;
  withholdingMinor?: number;
  withholdingReference?: string;
  paymentId?: Types.ObjectId;
  refundId?: Types.ObjectId;
  paymentMethod?: PaymentMethod;
  effectiveAt: Date;
  recordedAt: Date;
  referenceNumber?: string;
  reason?: string;
  notes?: string;
  createdBy: Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  operationKey?: string;
  payloadHash?: string;
}

export function financeActor(req: Request) {
  const identity = req as Request & { workspaceId?: string; userId: string; userName?: string; accountType?: string };
  const workspaceId = financeId(String(identity.workspaceId ?? identity.userId));
  const actorId = financeId(String(identity.userId));
  if (!workspaceId || !actorId) throw new FinanceError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  return {
    workspaceId, actorId, actorName: identity.userName,
    actorModel: (identity.accountType === 'member' ? 'TeamMember' : 'User') as LedgerEntry['createdByModel'],
  };
}
type FinanceActor = ReturnType<typeof financeActor>;

export function currencyFactor(currency: string) {
  try {
    return 10 ** (new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2);
  } catch { return 100; }
}
export function validateInvoiceTotal(amount: number, currency: string) {
  const factor = currencyFactor(currency);
  const rounded = Math.round(amount * factor);
  if (!Number.isSafeInteger(rounded) || rounded / factor !== amount) {
    const digits = Math.log10(factor);
    throw invalid(digits
      ? `The invoice total must use at most ${digits} decimal places for ${currency}. Correct the invoice before collecting payment.`
      : `The invoice total must be a whole ${currency} amount. Correct the invoice before collecting payment.`);
  }
}

export const currencyUnitExpression = (field: string) => ({
  $switch: {
    branches: [
      { case: { $in: [{ $toUpper: field }, ['JPY', 'KRW', 'VND', 'CLP', 'XAF', 'XOF']] }, then: 1 },
      { case: { $in: [{ $toUpper: field }, ['BHD', 'JOD', 'KWD', 'OMR', 'TND']] }, then: 1000 },
    ],
    default: 100,
  },
});

export function parseMinorAmount(value: unknown, currency: string, allowZero = false): number {
  if (!(CURRENCIES as readonly string[]).includes(currency)) {
    throw invalid('This invoice currency is outside the supported collection currencies.');
  }
  const raw = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  const match = /^(\d{1,13})(?:\.(\d{1,3}))?$/.exec(raw);
  const factor = currencyFactor(currency);
  const fractionDigits = Math.log10(factor);
  if (!match || (match[2] || '').length > fractionDigits) {
    throw invalid(`Enter an amount with up to ${fractionDigits} decimal places for ${currency}.`);
  }
  const fractional = Number((match[2] || '').padEnd(fractionDigits, '0'));
  const minor = Number(match[1]) * factor + fractional;
  if ((!allowZero && minor === 0) || !Number.isSafeInteger(minor)) {
    throw invalid(allowZero ? 'Enter a valid amount.' : 'Enter a valid amount greater than zero.');
  }
  return minor;
}

export function financeDate(value: unknown, label = 'Date') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    throw invalid(`Enter a valid ${label.toLowerCase()}.`);
  }
  const date = new Date(value);
  const day = new Date(value.slice(0, 10));
  if (!Number.isFinite(+date) || !Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw invalid(`Enter a valid ${label.toLowerCase()}.`);
  }
  return date;
}

export function financeText(value: unknown, label: string, max: number, required = false) {
  const text = value == null ? '' : typeof value === 'string' ? value.trim() : null;
  if (text === null || (required && !text) || text.length > max) {
    throw invalid(`${label} ${required ? 'is required and ' : ''}must be at most ${max} characters.`);
  }
  return text || undefined;
}

export function financeKey(req: Request) {
  const key = req.get('Idempotency-Key');
  if (key && !/^[A-Za-z0-9_.:-]{1,120}$/.test(key)) throw invalid('Invalid Idempotency-Key.');
  return key || undefined;
}

function payloadHash(data: unknown) {
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

type PaymentRecord = {
  _id: Types.ObjectId; invoiceId: Types.ObjectId; workspaceId: Types.ObjectId; clientId: Types.ObjectId;
  amount: number; currency: string; paymentDate: Date; paymentMethod: PaymentMethod;
  withholdingMinor?: number; withholdingReference?: string;
  referenceNumber?: string; notes?: string; status: 'Recorded' | 'Voided';
  voidedAt?: Date; voidedReason?: string; createdBy: Types.ObjectId; createdByModel: LedgerEntry['createdByModel'];
  createdAt: Date; updatedAt: Date; refundedMinor: number; pendingRefundMinor: number; refundableMinor: number;
};

type InvoiceLedger = {
  _id: Types.ObjectId; clientId: Types.ObjectId; workspaceId: Types.ObjectId; currency: string;
  grandTotal: number; amountPaid: number; dueDate: Date; status: InvoiceStatus;
  paidAt?: Date; viewedAt?: Date; financeRevision?: number; financeEntries?: LedgerEntry[];
};

export function paymentHistory(invoice: InvoiceLedger, legacy: readonly Omit<PaymentRecord, 'refundedMinor' | 'pendingRefundMinor' | 'refundableMinor'>[]) {
  const currency = invoice.currency || 'INR';
  const factor = currencyFactor(currency);
  const payments = new Map<string, PaymentRecord>();
  const add = (p: Omit<PaymentRecord, 'refundedMinor' | 'pendingRefundMinor' | 'refundableMinor'>) =>
    payments.set(String(p._id), { ...p, refundedMinor: 0, pendingRefundMinor: 0, refundableMinor: 0 });
  legacy.forEach(add);
  const entries = invoice.financeEntries || [];
  for (const entry of entries) {
    if (entry.kind !== 'receipt') continue;
    add({
      _id: entry._id, invoiceId: invoice._id, clientId: invoice.clientId, workspaceId: invoice.workspaceId,
      amount: entry.amountMinor / factor, currency, paymentMethod: entry.paymentMethod!,
      ...(entry.withholdingMinor ? { withholdingMinor: entry.withholdingMinor, withholdingReference: entry.withholdingReference } : {}),
      paymentDate: entry.effectiveAt, referenceNumber: entry.referenceNumber, notes: entry.notes,
      status: 'Recorded', createdAt: entry.recordedAt, updatedAt: entry.recordedAt,
      createdBy: entry.createdBy, createdByModel: entry.createdByModel,
    });
  }
  const closedRefunds = new Set(entries.filter(e => e.kind === 'refund' || e.kind === 'refund_rejected').map(e => String(e.refundId)));
  for (const entry of entries) {
    const p = payments.get(String(entry.paymentId));
    if (!p) continue;
    if (entry.kind === 'void') {
      p.status = 'Voided';
      p.voidedAt = entry.effectiveAt;
      p.voidedReason = entry.reason;
      p.updatedAt = entry.recordedAt;
    }
    if (entry.kind === 'refund') p.refundedMinor += entry.amountMinor;
    if (entry.kind === 'refund_request' && !closedRefunds.has(String(entry._id))) p.pendingRefundMinor += entry.amountMinor;
  }
  for (const p of payments.values()) {
    p.refundableMinor = p.status === 'Voided' ? 0 : Math.max(0, Math.round(p.amount * factor) - p.refundedMinor - p.pendingRefundMinor);
  }
  return [...payments.values()].sort((a, b) => +b.paymentDate - +a.paymentDate || String(b._id).localeCompare(String(a._id)));
}

function readLegacyPayments(invoice: InvoiceLedger) {
  return Payment.find({ workspaceId: invoice.workspaceId, invoiceId: invoice._id }).lean();
}

export async function listInvoicePayments(invoice: InvoiceLedger) {
  const legacy = await readLegacyPayments(invoice);
  return paymentHistory(invoice, legacy);
}

export function totalsFor(invoice: InvoiceLedger, payments: PaymentRecord[], today = new Date().toISOString().slice(0, 10)) {
  const factor = currencyFactor(invoice.currency || 'INR');
  let cashMinor = 0;
  let withholdingMinor = 0;
  for (const payment of payments) {
    if (payment.status === 'Voided') continue;
    cashMinor += Math.round(payment.amount * factor) - payment.refundedMinor;
    withholdingMinor += payment.withholdingMinor ?? 0;
  }
  const paidMinor = cashMinor + withholdingMinor;
  const totalMinor = Math.round(invoice.grandTotal * factor);
  const dueMinor = Math.max(0, totalMinor - paidMinor);
  const amountDue = totalMinor / factor === invoice.grandTotal ? dueMinor / factor
    : Math.max(0, Number((invoice.grandTotal - paidMinor / factor).toFixed(3)));
  let status = invoice.status;
  if (status !== 'Draft' && status !== 'Cancelled' && status !== 'Void') {
    if (amountDue === 0 && invoice.grandTotal > 0) status = 'Paid';
    else if (amountDue > 0 && invoice.dueDate.toISOString().slice(0, 10) < today) status = 'Overdue';
    else if (paidMinor > 0) status = 'Partially Paid';
    else status = invoice.viewedAt ? 'Viewed' : 'Sent';
  }
  return { amountPaid: paidMinor / factor, amountWithheld: withholdingMinor / factor, amountDue, status, dueMinor };
}

type Calendar = Awaited<ReturnType<typeof financeCalendar>>;
type Mutation = (invoice: InvoiceLedger, payments: PaymentRecord[], calendar: Calendar) => LedgerEntry | 'Cancelled' | 'Void';

async function readInvoice(invoiceId: Types.ObjectId, workspaceId: Types.ObjectId) {
  const invoice = await Invoice.findOne({ _id: invoiceId, workspaceId }).select('+financeEntries +financeRevision').lean();
  if (!invoice) throw missingInvoice();
  return invoice;
}

function safeEntry(entry: LedgerEntry) {
  const { operationKey: _key, payloadHash: _hash, ...rest } = entry;
  return rest;
}

async function mutate(actor: FinanceActor, invoiceId: Types.ObjectId, key: string | undefined, tag: string,
  requestHash: string, plan: Mutation) {
  const calendar = await financeCalendar(actor.workspaceId);
  const operationKey = key ? `${tag}:${key}` : undefined;
  for (let attempt = 0; attempt < 6; attempt++) {
    const invoice = await readInvoice(invoiceId, actor.workspaceId);
    const entries = invoice.financeEntries || [];
    const legacy = await readLegacyPayments(invoice);
    const payments = paymentHistory(invoice, legacy);
    const existing = operationKey && entries.find(entry => entry.operationKey === operationKey);
    if (existing) {
      if (existing.payloadHash !== requestHash) throw conflict('This request key was already used for different data.');
      return mutationResult(invoice, payments, existing, true);
    }

    const action = plan(invoice, payments, calendar);
    const entry = typeof action === 'object' ? { ...action, operationKey, payloadHash: operationKey ? requestHash : undefined } : undefined;
    const nextPayments = entry ? paymentHistory({ ...invoice, financeEntries: [...entries, entry] }, legacy) : payments;
    const now = new Date();
    const totals = totalsFor(invoice, nextPayments, calendar.today);
    const status = typeof action === 'string' ? action : totals.status;
    const event = entry?.kind === 'receipt' ? (status === 'Paid' ? 'marked_paid' : 'payment_recorded') :
      entry?.kind === 'void' ? 'payment_voided' :
      entry?.kind === 'refund_request' ? 'refund_requested' :
      entry?.kind === 'refund_rejected' ? 'refund_rejected' :
      entry?.kind === 'refund' ? 'refund_confirmed' :
      status === 'Void' ? 'voided' : 'cancelled';
    const updated = await Invoice.findOneAndUpdate(
      {
        _id: invoiceId, workspaceId: actor.workspaceId, status: invoice.status,
        financeRevision: invoice.financeRevision ?? { $exists: false },
      },
      {
        $set: { amountPaid: totals.amountPaid, amountWithheld: totals.amountWithheld, amountDue: totals.amountDue, status,
          ...(status === 'Paid' ? { paidAt: invoice.paidAt || now } : {}),
          ...(status === 'Void' ? { voidedAt: now } : {}),
          ...(status === 'Cancelled' ? { cancelledAt: now } : {}),
        },
        ...(status === 'Sent' || status === 'Viewed' || status === 'Partially Paid' || status === 'Overdue'
          ? { $unset: { paidAt: 1 } } : {}),
        $inc: { financeRevision: 1 },
        $push: {
          ...(entry ? { financeEntries: entry } : {}),
          auditTrail: { at: now, action: event, actor: actor.actorName || 'Finance',
            meta: { actorId: actor.actorId, actorModel: actor.actorModel,
              ...(entry ? { entryId: entry._id, paymentId: entry.paymentId || entry._id,
                amountMinor: entry.amountMinor, withholdingMinor: entry.withholdingMinor,
                withholdingReference: entry.withholdingReference, currency: invoice.currency, reason: entry.reason } : {}),
            },
          },
        },
      },
      { returnDocument: 'after' },
    ).lean();
    if (updated) return mutationResult(updated, nextPayments, entry, false);
  }
  throw conflict('This invoice is being updated. Review the latest balance and retry.');
}

function mutationResult(invoice: InvoiceLedger, payments: PaymentRecord[], entry?: LedgerEntry, replayed = false) {
  const { financeEntries: _entries, financeRevision: _revision, ...view } = invoice;
  return {
    invoice: view,
    ...(entry ? { entry: safeEntry(entry), payment: payments.find(p => String(p._id) === String(entry.paymentId || entry._id)) } : {}),
    replayed,
  };
}

function newEntry(actor: FinanceActor, data: Omit<LedgerEntry, '_id' | 'recordedAt' | 'createdBy' | 'createdByModel'>): LedgerEntry {
  return { ...data, _id: new Types.ObjectId(), recordedAt: new Date(), createdBy: actor.actorId, createdByModel: actor.actorModel };
}

export async function postInvoicePayment(req: Request, invoiceId: Types.ObjectId, requireReference = false) {
  const actor = financeActor(req);
  const referenceNumber = financeText(req.body.referenceNumber, 'Reference', 120);
  const notes = financeText(req.body.notes, 'Notes', 2000);
  const paymentMethod = req.body.paymentMethod;
  if (!PAYMENT_METHODS.includes(paymentMethod)) throw new FinanceError(400, 'INVALID_PAYMENT_DATA', 'Invalid payment method');
  const date = req.body.paymentDate ? financeDate(req.body.paymentDate, 'Payment date') : null;
  const withholdingReference = financeText(req.body.withholdingReference, 'Withholding reference', 120);
  const withholdingAmount = req.body.withholdingAmount;
  const hasWithholding = withholdingAmount !== undefined && withholdingAmount !== null && withholdingAmount !== '';
  if (!hasWithholding) {
    const numeric = typeof req.body.amount === 'number' || typeof req.body.amount === 'string' ? Number(req.body.amount) : NaN;
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw new FinanceError(400, 'INVALID_PAYMENT_DATA', 'Payment amount must be greater than zero');
    }
  }
  const hashValues = [String(req.body.amount).trim(), paymentMethod, date, referenceNumber, notes];
  // Existing receipt retries retain their original fingerprint.
  if (hasWithholding || withholdingReference) hashValues.push(String(withholdingAmount).trim(), withholdingReference);
  return mutate(actor, invoiceId, financeKey(req), 'receipt', payloadHash(hashValues),
    (invoice, payments, { today, dayOf }) => {
      const withholdingMinor = hasWithholding ? parseMinorAmount(withholdingAmount, invoice.currency, true) : 0;
      if (withholdingReference && !withholdingMinor) throw invalid('Enter a withholding amount for this reference.');
      const amountMinor = parseMinorAmount(req.body.amount, invoice.currency, withholdingMinor > 0);
      if (requireReference && amountMinor > 0 && !referenceNumber) throw invalid('Enter a payment reference.');
      const paymentDay = date ? dayOf(date) : today;
      if (paymentDay > today) throw invalid('A recorded payment date cannot be in the future.');
      if (invoice.status === 'Draft') throw conflict('Send the invoice before recording a payment against it');
      if (invoice.status === 'Cancelled' || invoice.status === 'Void') throw conflict(`Cannot record a payment on a ${invoice.status.toLowerCase()} invoice`);
      validateInvoiceTotal(invoice.grandTotal, invoice.currency);
      const { dueMinor, amountDue } = totalsFor(invoice, payments, today);
      if (amountMinor + withholdingMinor > dueMinor) {
        const label = withholdingMinor ? 'Amount received plus withholding' : 'Payment';
        throw new FinanceError(400, 'PAYMENT_EXCEEDS_BALANCE',
          `${label} cannot exceed the outstanding balance of ${amountDue.toFixed(Math.log10(currencyFactor(invoice.currency)))}`);
      }
      const normalizedReference = referenceNumber?.normalize('NFKC').toLowerCase();
      if (normalizedReference && payments.some(payment =>
        payment.status === 'Recorded' && payment.paymentMethod === paymentMethod &&
        payment.referenceNumber?.trim().normalize('NFKC').toLowerCase() === normalizedReference)) {
        throw new FinanceError(409, 'DUPLICATE_PAYMENT_REFERENCE', 'A receipt with this payment method and reference is already recorded on this invoice.');
      }
      return newEntry(actor, { kind: 'receipt', paymentMethod, amountMinor,
        ...(withholdingMinor ? { withholdingMinor, withholdingReference } : {}),
        effectiveAt: new Date(paymentDay), referenceNumber, notes });
    });
}

export async function voidInvoiceReceipt(req: Request, invoiceId: Types.ObjectId, paymentId: Types.ObjectId) {
  const actor = financeActor(req);
  const reason = financeText(req.body?.reason, 'Reason', 500);
  try {
    return await withBankingLock(actor.workspaceId, async () => {
      const bankMatch = await BankDecision.exists({
        workspaceId: actor.workspaceId, active: true,
        $or: [{ sourceKey: `receipt:${paymentId}` }, { sourceKeys: `receipt:${paymentId}` }],
      });
      return mutate(actor, invoiceId, financeKey(req), 'void', payloadHash([paymentId, reason]),
        (invoice, payments) => {
          const payment = payments.find(p => p._id.equals(paymentId));
          if (!payment) throw new FinanceError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
          if (bankMatch) throw conflict('Reverse the active bank reconciliation match before voiding this receipt.');
          if (payment.status === 'Voided') throw conflict('Payment is already voided');
          if (!reason) throw invalid('Enter a reason for voiding the receipt.');
          if (payment.refundedMinor || payment.pendingRefundMinor) throw conflict('A receipt with refund activity cannot be voided.');
          return newEntry(actor, { kind: 'void', paymentId, reason, paymentMethod: payment.paymentMethod,
            amountMinor: Math.round(payment.amount * currencyFactor(invoice.currency)),
            ...(payment.withholdingMinor ? { withholdingMinor: payment.withholdingMinor, withholdingReference: payment.withholdingReference } : {}),
            effectiveAt: new Date() });
        });
    });
  } catch (error) {
    if (error instanceof BankingBusyError) throw new FinanceError(503, 'BANKING_BUSY', error.message);
    throw error;
  }
}

export function invalidateInvoice(req: Request, invoiceId: Types.ObjectId, status: 'Void' | 'Cancelled') {
  return mutate(financeActor(req), invoiceId, undefined, '', '', (invoice, payments) => {
    if (status === 'Void' ? invoice.status === 'Void' : invoice.status === 'Void' || invoice.status === 'Cancelled') {
      throw conflict(`Invoice is already ${invoice.status.toLowerCase()}`);
    }
    if (status === 'Cancelled' && totalsFor(invoice, payments).amountPaid > 0) {
      throw conflict('Cannot cancel an invoice with payments recorded against it — void it instead');
    }
    return status;
  });
}

export async function requestRefund(req: Request, invoiceId: Types.ObjectId, paymentId: Types.ObjectId) {
  const actor = financeActor(req);
  const reason = financeText(req.body.reason, 'Reason', 500, true);
  return mutate(actor, invoiceId, financeKey(req), 'refund_request', payloadHash([paymentId, String(req.body.amount).trim(), reason]),
    (invoice, payments) => {
      const amountMinor = parseMinorAmount(req.body.amount, invoice.currency);
      const payment = payments.find(p => p._id.equals(paymentId));
      if (!payment) throw new FinanceError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
      if (amountMinor > payment.refundableMinor) throw conflict('The amount is higher than the remaining refundable balance.');
      return newEntry(actor, { kind: 'refund_request', paymentId, amountMinor, reason,
        paymentMethod: payment.paymentMethod, effectiveAt: new Date() });
    });
}

export async function settleRefund(req: Request, invoiceId: Types.ObjectId, refundId: Types.ObjectId, rejected: boolean) {
  const actor = financeActor(req);
  const kind = rejected ? 'refund_rejected' : 'refund';
  const referenceNumber = rejected ? undefined : financeText(req.body.referenceNumber, 'Refund reference', 120, true);
  const reason = rejected ? financeText(req.body.reason, 'Rejection reason', 500, true) : undefined;
  const date = rejected ? null : financeDate(req.body.refundDate, 'Refund date');
  return mutate(actor, invoiceId, financeKey(req), kind, payloadHash([refundId, referenceNumber, reason, date]),
    (invoice, payments, { today, dayOf }) => {
      const refundDay = date ? dayOf(date) : undefined;
      if (refundDay && refundDay > today) throw invalid('A confirmed refund date cannot be in the future.');
      const entries = invoice.financeEntries || [];
      const request = entries.find(entry => entry.kind === 'refund_request' && entry._id.equals(refundId));
      if (!request) throw new FinanceError(404, 'REFUND_NOT_FOUND', 'Refund request not found');
      if (entries.some(entry => entry.refundId?.equals(refundId))) throw conflict('This refund is already closed.');
      const payment = payments.find(p => p._id.equals(request.paymentId!));
      if (!payment || payment.status !== 'Recorded') throw conflict('The original receipt is unavailable.');
      if (refundDay && refundDay < dayOf(payment.paymentDate)) throw invalid('The refund date cannot be earlier than the original payment date.');
      return newEntry(actor, { kind, paymentId: payment._id, refundId, amountMinor: request.amountMinor,
        paymentMethod: payment.paymentMethod, referenceNumber, reason: reason || request.reason,
        effectiveAt: refundDay ? new Date(refundDay) : new Date() });
    });
}
