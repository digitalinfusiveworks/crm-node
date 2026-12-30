import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * KeywordsFly's GST tax invoice to a workspace — and, with `kind: 'credit_note'`,
 * the credit note that reverses (part of) one on refund. One collection for
 * both keeps the document list and PDF code in one place; the numbering
 * series are separate (see models/DocumentCounter.ts).
 *
 * Issued only after money is received. Never edited: seller and buyer details
 * are SNAPSHOTS taken at issue time, so later profile edits don't rewrite a
 * filed tax document.
 *
 * status (BILLING_V2_PLAN.md §10): issued → credited (fully refunded) or void.
 * A partial refund leaves it `issued` with linked credit notes. The PDF is
 * rendered ONCE after the payment commits and kept privately on S3 (`pdf`);
 * downloads use a short-lived signed URL and the file is never regenerated.
 */
export const INVOICE_STATUSES = ['issued', 'void', 'credited'] as const;
export type InvoiceStatus = typeof INVOICE_STATUSES[number];

export interface IPartySnapshot {
  legalName: string;
  tradeName?: string;
  gstin?: string;
  pan?: string;
  cin?: string;
  address?: string;
  city?: string;
  state?: string;
  stateCode?: string;
  postalCode?: string;
  country?: string;
  email?: string;
  phone?: string;
}

export interface IBillingInvoice extends Document {
  workspaceId: Types.ObjectId;
  kind: 'invoice' | 'credit_note';
  status: InvoiceStatus;
  number: string;
  fy: string;
  issueDate: Date;

  seller: IPartySnapshot & { lutArn?: string; lutFy?: string; signatoryName?: string; sacCode?: string };
  buyer: IPartySnapshot;
  placeOfSupply: { state?: string; stateCode?: string; country?: string };
  supplyType: 'intra' | 'inter' | 'export';
  reverseCharge: boolean;

  /**
   * `amountMinor` is the line's TAXABLE value (lines add up to taxableMinor).
   * A coupon purchase also carries the list price and the discount, printed as
   * "price → Less: coupon CODE → taxable" (pre-supply discount shown on the invoice).
   */
  lines: { description: string; sacCode?: string; periodStart?: Date; periodEnd?: Date; amountMinor: number; grossMinor?: number; discountMinor?: number; discountLabel?: string }[];
  currency: string;
  /** Total discount on this invoice before GST (0 when none). */
  discountMinor?: number;
  couponCode?: string;
  taxableMinor: number;
  cgstRate: number; cgstMinor: number;
  sgstRate: number; sgstMinor: number;
  igstRate: number; igstMinor: number;
  totalMinor: number;
  inrEquivalentMinor?: number;
  fxRate?: number;
  notes?: string;

  billingPaymentId?: Types.ObjectId;
  originalInvoiceId?: Types.ObjectId;   // credit notes only
  refundId?: string;                    // credit notes only
  reason?: string;                      // credit notes only
  pdf?: { s3Key: string; sha256: string; sizeBytes: number; generatedAt: Date } | null;

  createdAt: Date;
  updatedAt: Date;
}

const Party = {
  legalName:  { type: String, required: true },
  tradeName:  String,
  gstin:      String,
  pan:        String,
  cin:        String,
  address:    String,
  city:       String,
  state:      String,
  stateCode:  String,
  postalCode: String,
  country:    String,
  email:      String,
  phone:      String,
};

const BillingInvoiceSchema = new Schema<IBillingInvoice>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind:        { type: String, enum: ['invoice', 'credit_note'], default: 'invoice' },
    status:      { type: String, enum: INVOICE_STATUSES, default: 'issued' },
    number:      { type: String, required: true, unique: true },
    fy:          { type: String, required: true },
    issueDate:   { type: Date, required: true },

    seller: { ...Party, lutArn: String, lutFy: String, signatoryName: String, sacCode: String },
    buyer:  Party,
    placeOfSupply: { state: String, stateCode: String, country: String },
    supplyType:    { type: String, enum: ['intra', 'inter', 'export'], required: true },
    reverseCharge: { type: Boolean, default: false },

    lines: [{
      _id: false,
      description: { type: String, required: true },
      sacCode:     String,
      periodStart: Date,
      periodEnd:   Date,
      amountMinor: { type: Number, required: true },
      grossMinor:    Number,
      discountMinor: Number,
      discountLabel: String,
    }],
    currency:     { type: String, required: true },
    discountMinor: { type: Number, default: 0 },
    couponCode:    String,
    taxableMinor: { type: Number, required: true },
    cgstRate: { type: Number, default: 0 }, cgstMinor: { type: Number, default: 0 },
    sgstRate: { type: Number, default: 0 }, sgstMinor: { type: Number, default: 0 },
    igstRate: { type: Number, default: 0 }, igstMinor: { type: Number, default: 0 },
    totalMinor: { type: Number, required: true },
    inrEquivalentMinor: Number,
    fxRate:             Number,
    notes:              String,

    billingPaymentId:  { type: Schema.Types.ObjectId, ref: 'BillingPayment' },
    originalInvoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice' },
    refundId:          String,
    reason:            String,
    pdf: {
      type: new Schema({ s3Key: String, sha256: String, sizeBytes: Number, generatedAt: Date }, { _id: false }),
      default: null,
    },
  },
  { timestamps: true }
);

BillingInvoiceSchema.index({ workspaceId: 1, issueDate: -1 });
BillingInvoiceSchema.index({ billingPaymentId: 1, kind: 1 });
// One tax invoice per payment.
BillingInvoiceSchema.index(
  { billingPaymentId: 1 },
  { name: 'one_invoice_per_payment', unique: true, partialFilterExpression: { kind: 'invoice', billingPaymentId: { $type: 'objectId' } } }
);

export default mongoose.model<IBillingInvoice>('BillingInvoice', BillingInvoiceSchema);
