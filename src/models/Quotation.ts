import mongoose, { Document, Schema } from 'mongoose';

/**
 * Quotation — second stage of the Quote-to-Cash workflow (Cubigent CRM):
 * Client Directory → Service Catalog → Quotation → E-Signature → Invoice →
 * Payment.
 *
 * Line items snapshot name/price/tax/description from CatalogService at
 * creation time (spec §18 "Historical Pricing") — they never re-read the
 * live catalog document, so a later price change on the catalog does not
 * retroactively change an existing quotation.
 *
 * Versioning: once a quotation is sent, further edits do not overwrite the
 * customer-facing document in place. `versions` holds an immutable snapshot
 * per version; `currentVersion` points at the live one. A signed version
 * (see `signature`) must never be mutated — see controllers/quotations.ts
 * `updateQuotation` for the enforcement.
 */

export const QUOTATION_STATUSES = [
  'Draft', 'Sent', 'Viewed', 'Accepted', 'Rejected', 'Expired', 'Cancelled',
] as const;
export type QuotationStatus = typeof QUOTATION_STATUSES[number];

export const SIGNATURE_STATUSES = ['Pending', 'Signed', 'Declined', 'Expired'] as const;
export type SignatureStatus = typeof SIGNATURE_STATUSES[number];

export const DISCOUNT_TYPES = ['percentage', 'amount'] as const;
export type DiscountType = typeof DISCOUNT_TYPES[number];

export interface IQuotationItem {
  serviceId?:  mongoose.Types.ObjectId; // absent only if the source service was later hard-removed (should not normally happen — see spec §18)
  name:        string;   // snapshot — CatalogService.name at add-time
  description?: string;  // snapshot
  quantity:    number;
  unit:        string;
  unitPrice:   number;   // snapshot of basePrice (or an overridden price, if permitted)
  discountType: DiscountType;
  discountValue: number;
  taxRatePercent: number;

  // Server-computed, never trusted from the client — see recalcItem().
  grossAmount:    number;
  discountAmount: number;
  taxableAmount:  number;
  taxAmount:      number;
  lineTotal:      number;
}

const QuotationItemSchema = new Schema<IQuotationItem>(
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

export interface IQuotationVersion {
  versionNumber: number;
  items:      IQuotationItem[];
  subtotal:      number;
  totalDiscount: number;
  taxableAmount: number;
  totalTax:      number;
  grandTotal:    number;
  currency:      string;
  paymentTerms?: string;
  notes?:        string;
  terms?:        string;
  status:        QuotationStatus; // status of the quotation AT the time this version was frozen
  createdAt:     Date;
  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const QuotationVersionSchema = new Schema<IQuotationVersion>(
  {
    versionNumber: { type: Number, required: true },
    items: { type: [QuotationItemSchema], required: true },
    subtotal:      { type: Number, required: true },
    totalDiscount: { type: Number, required: true },
    taxableAmount: { type: Number, required: true },
    totalTax:      { type: Number, required: true },
    grandTotal:    { type: Number, required: true },
    currency:      { type: String, required: true },
    paymentTerms:  { type: String, trim: true },
    notes:         { type: String, trim: true },
    terms:         { type: String, trim: true },
    status:        { type: String, enum: QUOTATION_STATUSES, required: true },
    createdAt:      { type: Date, default: () => new Date() },
    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { _id: false }
);

export interface ISignature {
  status:      SignatureStatus;
  signerName?:  string;
  signerEmail?: string;
  signedAt?:    Date;
  versionNumber?: number; // which version was signed
  ipAddress?:   string;
  userAgent?:   string;
  declineReason?: string;
  signatureDataUrl?: string; // base64 signature image/data, if captured
}

const SignatureSchema = new Schema<ISignature>(
  {
    status:      { type: String, enum: SIGNATURE_STATUSES, default: 'Pending' },
    signerName:  { type: String, trim: true },
    signerEmail: { type: String, trim: true, lowercase: true },
    signedAt:    { type: Date },
    versionNumber: { type: Number },
    ipAddress:   { type: String },
    userAgent:   { type: String },
    declineReason: { type: String, trim: true },
    signatureDataUrl: { type: String },
  },
  { _id: false }
);

export interface IQuotationAuditEntry {
  at:     Date;
  action: string; // e.g. 'created', 'sent', 'viewed', 'accepted', 'rejected', 'signed', 'cancelled', 'edited'
  actor?: string; // display name, or 'Client' for client-side actions
  meta?:  Record<string, any>;
}

const QuotationAuditSchema = new Schema<IQuotationAuditEntry>(
  {
    at:     { type: Date, default: () => new Date() },
    action: { type: String, required: true },
    actor:  { type: String },
    meta:   { type: Schema.Types.Mixed },
  },
  { _id: false }
);

export interface IQuotation extends Document {
  workspaceId: mongoose.Types.ObjectId;

  quotationNumber: string; // e.g. "QT-2026-0001", assigned once on creation, immutable

  clientId: mongoose.Types.ObjectId;

  quotationDate: Date;
  validUntil:    Date;

  ownerId:    mongoose.Types.ObjectId;
  ownerModel: 'User' | 'TeamMember';

  currency:      string;
  paymentTerms?: string;

  status: QuotationStatus;

  notes?: string;
  terms?: string;

  items: IQuotationItem[];

  // Server-computed totals for the CURRENT (live/draft-editable) state —
  // mirrors the latest version's totals once sent. See recalcTotals().
  subtotal:      number;
  totalDiscount: number;
  taxableAmount: number;
  totalTax:      number;
  grandTotal:    number;

  currentVersion: number;
  versions: IQuotationVersion[];

  signature: ISignature;

  // Secure, non-guessable token for the client-facing page (spec §26) —
  // never expose _id in the public URL.
  publicToken: string;

  sentAt?:      Date;
  viewedAt?:    Date;
  acceptedAt?:  Date;
  rejectedAt?:  Date;
  rejectReason?: string;
  expiredAt?:   Date;
  cancelledAt?: Date;

  // Set once an invoice has been created from this quotation. Not a strict
  // 1:1 — spec §12 explicitly allows multiple invoices (partial/milestone
  // billing) from one quotation later, so this tracks the most recent one
  // for the "Create Invoice" UI, while Invoice.quotationId is the real link.
  lastInvoiceId?: mongoose.Types.ObjectId;

  auditTrail: IQuotationAuditEntry[];

  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';

  createdAt: Date;
  updatedAt: Date;
}

const QuotationSchema = new Schema<IQuotation>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    quotationNumber: { type: String, required: true, trim: true },

    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },

    quotationDate: { type: Date, required: true, default: () => new Date() },
    validUntil:    { type: Date, required: true },

    ownerId:    { type: Schema.Types.ObjectId, refPath: 'ownerModel', required: true },
    ownerModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    currency:      { type: String, required: true, default: 'INR' },
    paymentTerms:  { type: String, trim: true },

    status: { type: String, enum: QUOTATION_STATUSES, default: 'Draft' },

    notes: { type: String, trim: true },
    terms: { type: String, trim: true },

    items: { type: [QuotationItemSchema], default: [] },

    subtotal:      { type: Number, default: 0 },
    totalDiscount: { type: Number, default: 0 },
    taxableAmount: { type: Number, default: 0 },
    totalTax:      { type: Number, default: 0 },
    grandTotal:    { type: Number, default: 0 },

    currentVersion: { type: Number, default: 0 }, // 0 = never sent yet, still pure Draft
    versions: { type: [QuotationVersionSchema], default: [] },

    signature: { type: SignatureSchema, default: () => ({ status: 'Pending' }) },

    publicToken: { type: String, required: true },

    sentAt:     { type: Date },
    viewedAt:   { type: Date },
    acceptedAt: { type: Date },
    rejectedAt: { type: Date },
    rejectReason: { type: String, trim: true },
    expiredAt:  { type: Date },
    cancelledAt: { type: Date },

    lastInvoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },

    auditTrail: { type: [QuotationAuditSchema], default: [] },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

QuotationSchema.index({ workspaceId: 1, quotationNumber: 1 }, { unique: true });
QuotationSchema.index({ workspaceId: 1, status: 1 });
QuotationSchema.index({ workspaceId: 1, clientId: 1 });
QuotationSchema.index({ workspaceId: 1, ownerId: 1 });
QuotationSchema.index({ workspaceId: 1, validUntil: 1 });
QuotationSchema.index({ publicToken: 1 }, { unique: true });

export default mongoose.model<IQuotation>('Quotation', QuotationSchema);
