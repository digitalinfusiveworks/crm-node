import mongoose, { Document, Schema } from 'mongoose';
import type { LedgerEntry } from '../services/finance/ledger';

/**
 * Invoice — final stage of the Quote-to-Cash workflow (Cubigent CRM):
 * Client Directory → Service Catalog → Quotation → E-Signature → Invoice →
 * Payment.
 *
 * Line items follow the exact same snapshot rule as Quotation (spec §9,
 * §18): name/price/tax/description are copied at creation time — from the
 * source Quotation if created via createInvoiceFromQuotation, or straight
 * from CatalogService for a manually created invoice — and never re-read
 * live afterwards. Historical invoices must keep working even if the
 * catalog service or the source quotation is later changed or archived.
 *
 * Unlike Quotation, invoices are not versioned once sent — spec §10 has no
 * versioning requirement for invoices, only immutability of the financial
 * facts once payment activity exists. Editing is blocked once any payment
 * has been recorded (see controllers/invoices.ts updateInvoice) or once the
 * invoice is Cancelled/Void.
 */

export const INVOICE_STATUSES = [
  'Draft', 'Sent', 'Viewed', 'Partially Paid', 'Paid', 'Overdue', 'Cancelled', 'Void',
] as const;
export type InvoiceStatus = typeof INVOICE_STATUSES[number];

export const DISCOUNT_TYPES = ['percentage', 'amount'] as const;
export type DiscountType = typeof DISCOUNT_TYPES[number];

export interface IInvoiceItem {
  serviceId?:  mongoose.Types.ObjectId;
  name:        string;
  description?: string;
  quantity:    number;
  unit:        string;
  unitPrice:   number;
  discountType: DiscountType;
  discountValue: number;
  taxRatePercent: number;

  grossAmount:    number;
  discountAmount: number;
  taxableAmount:  number;
  taxAmount:      number;
  lineTotal:      number;
}

const InvoiceItemSchema = new Schema<IInvoiceItem>(
  {
    serviceId:   { type: Schema.Types.ObjectId, ref: 'CatalogService' },
    name:        { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    quantity:    { type: Number, required: true, min: 0.0001 },
    unit:        { type: String, required: true, trim: true },
    unitPrice:   { type: Number, required: true, min: 0 },
    discountType:  { type: String, enum: DISCOUNT_TYPES, default: 'percentage' },
    discountValue: { type: Number, default: 0, min: 0 },
    taxRatePercent: { type: Number, default: 0, min: 0, max: 100 },

    grossAmount:    { type: Number, required: true, min: 0 },
    discountAmount: { type: Number, required: true, min: 0 },
    taxableAmount:  { type: Number, required: true, min: 0 },
    taxAmount:      { type: Number, required: true, min: 0 },
    lineTotal:      { type: Number, required: true, min: 0 },
  },
  { _id: true }
);

export interface IInvoiceAuditEntry {
  at:     Date;
  action: string; // 'created', 'sent', 'viewed', 'payment_recorded', 'marked_paid', 'cancelled', 'voided', 'edited'
  actor?: string;
  meta?:  Record<string, any>;
}

const InvoiceAuditSchema = new Schema<IInvoiceAuditEntry>(
  {
    at:     { type: Date, default: () => new Date() },
    action: { type: String, required: true },
    actor:  { type: String },
    meta:   { type: Schema.Types.Mixed },
  },
  { _id: false }
);

// New customer money movements are appended alongside the invoice. This keeps
// the movement, balance revision and audit entry atomic on standalone MongoDB.
const FinanceEntrySchema = new Schema<LedgerEntry>({
  kind: { type: String, enum: ['receipt', 'void', 'refund_request', 'refund_rejected', 'refund'], required: true },
  amountMinor: { type: Number, required: true, min: 0 },
  withholdingMinor: { type: Number, min: 1 },
  withholdingReference: String,
  paymentId: Schema.Types.ObjectId,
  refundId: Schema.Types.ObjectId,
  paymentMethod: String,
  effectiveAt: { type: Date, required: true },
  recordedAt: { type: Date, required: true },
  referenceNumber: String,
  reason: String,
  notes: String,
  createdBy: { type: Schema.Types.ObjectId, required: true },
  createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  operationKey: String,
  payloadHash: String,
});

export interface IInvoice extends Document {
  workspaceId: mongoose.Types.ObjectId;

  invoiceNumber: string; // e.g. "INV-2026-0001", immutable once assigned

  clientId: mongoose.Types.ObjectId;

  invoiceDate: Date;
  dueDate:     Date;

  // Set only when created from a Quotation (spec §12). Optional — a manual
  // invoice with no quotation behind it is a valid path too (spec §22 UI
  // nav shows "+ Create Invoice" as its own primary CTA on the Invoices
  // page, separate from a quotation's "Create Invoice" action).
  quotationId?: mongoose.Types.ObjectId;
  quotationNumber?: string; // denormalized snapshot for display without a populate

  // Free-text, snapshotted at creation — Client has no structured address
  // fields today, and per spec §9/§18 a billing address must not silently
  // change on an already-issued invoice even if the client record is later
  // corrected.
  billingAddress: string;
  billingCountry?: string;
  billingRegion?: string;
  issuedParties?: { company: any; client: any };
  gstin?: string;

  taxSnapshot?: Record<string, unknown>;
  /** Inputs for the tax engine that are not part of the billing address. */
  taxContext?: { taxMode?: "none" | "manual"; taxType?: string; transactionType?: string; shipToCountry?: string; shipToRegion?: string; priceBasis?: 'exclusive' | 'inclusive'; exemptionId?: string };
  currency:      string;
  paymentTerms?: string;

  status: InvoiceStatus;

  notes?: string;
  terms?: string;

  items: IInvoiceItem[];

  subtotal:      number;
  totalDiscount: number;
  taxableAmount: number;
  totalTax:      number;
  grandTotal:    number;

  amountPaid: number;
  amountWithheld?: number;
  amountDue:  number; // maintained as grandTotal - amountPaid on every recalculation

  sentAt?:   Date;
  viewedAt?: Date;
  paidAt?:   Date;
  cancelledAt?: Date;
  voidedAt?: Date;

  // Secure, non-guessable token for the client-facing invoice page (spec §26).
  publicToken: string;

  auditTrail: IInvoiceAuditEntry[];
  financeEntries?: LedgerEntry[];
  financeRevision?: number;

  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';

  createdAt: Date;
  updatedAt: Date;
}

const InvoiceSchema = new Schema<IInvoice>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    invoiceNumber: { type: String, required: true, trim: true },

    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },

    invoiceDate: { type: Date, required: true, default: () => new Date() },
    dueDate:     { type: Date, required: true },

    quotationId:     { type: Schema.Types.ObjectId, ref: 'Quotation' },
    quotationNumber: { type: String, trim: true },

    billingAddress: { type: String, required: true, trim: true },
    gstin:          { type: String, trim: true },

    billingCountry: { type: String },
    billingRegion: { type: String },
    issuedParties: { type: Schema.Types.Mixed },
    taxSnapshot:  { type: Schema.Types.Mixed },
    taxContext: {
      taxMode:     { type: String, enum: ['none', 'manual'] },
      taxType: String,
      transactionType: String,
      shipToCountry:   String,
      shipToRegion:    String,
      priceBasis:      { type: String, enum: ['exclusive', 'inclusive'] },
      exemptionId:     String,
    },
    currency:     { type: String, required: true, default: 'INR' },
    paymentTerms: { type: String, trim: true },

    status: { type: String, enum: INVOICE_STATUSES, default: 'Draft' },

    notes: { type: String, trim: true },
    terms: { type: String, trim: true },

    items: { type: [InvoiceItemSchema], default: [] },

    subtotal:      { type: Number, default: 0 },
    totalDiscount: { type: Number, default: 0 },
    taxableAmount: { type: Number, default: 0 },
    totalTax:      { type: Number, default: 0 },
    grandTotal:    { type: Number, default: 0 },

    amountPaid: { type: Number, default: 0, min: 0 },
    amountWithheld: { type: Number, min: 0 },
    amountDue:  { type: Number, default: 0, min: 0 },

    sentAt:      { type: Date },
    viewedAt:    { type: Date },
    paidAt:      { type: Date },
    cancelledAt: { type: Date },
    voidedAt:    { type: Date },

    publicToken: { type: String, required: true },

    auditTrail: { type: [InvoiceAuditSchema], default: [] },
    financeEntries: { type: [FinanceEntrySchema], select: false, default: undefined },
    financeRevision: { type: Number, select: false },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

InvoiceSchema.index({ workspaceId: 1, invoiceNumber: 1 }, { unique: true });
InvoiceSchema.index({ workspaceId: 1, status: 1 });
InvoiceSchema.index({ workspaceId: 1, clientId: 1 });
InvoiceSchema.index({ workspaceId: 1, quotationId: 1 });
InvoiceSchema.index({ workspaceId: 1, dueDate: 1 });
InvoiceSchema.index({ publicToken: 1 }, { unique: true });

export default mongoose.model<IInvoice>('Invoice', InvoiceSchema);
