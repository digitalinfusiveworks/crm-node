import mongoose, { Document, Schema } from 'mongoose';

/**
 * A marketing contact. NOTE: this codebase has no Contacts module (CLAUDE.md:
 * "Contact module — not built"), so Leads are the CRM's person record. This
 * collection holds the marketing view — consent, tags, segments — and links back
 * to a Lead / Client by id instead of copying CRM data (handover §20).
 */
export interface IMarketingContact extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  email?: string | null;
  emailKey?: string | null;
  /** Digits only, with country code, e.g. 919876543210 — the identity WhatsApp uses. */
  phoneKey?: string | null;
  countryIso?: string | null;
  source: string;
  lifecycle: 'subscriber' | 'lead' | 'customer' | 'other';
  tags: string[];
  customFields: Record<string, any>;
  leadId?: mongoose.Types.ObjectId | null;
  clientId?: mongoose.Types.ObjectId | null;
  leadScore?: number | null;
  lastActivityAt?: Date | null;
  status: 'active' | 'archived';
  /** Set when the person's data was erased on request. The row remains only as an anonymised shell. */
  erasedAt?: Date | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
const MarketingContactSchema = new Schema<IMarketingContact>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    email: { type: String, trim: true, lowercase: true, default: null },
    emailKey: { type: String, default: null },
    phoneKey: { type: String, default: null },
    countryIso: { type: String, default: null },
    source: { type: String, default: 'manual' },
    lifecycle: { type: String, enum: ['subscriber', 'lead', 'customer', 'other'], default: 'subscriber' },
    tags: { type: [String], default: [] },
    customFields: { type: Schema.Types.Mixed, default: {} },
    leadId: { type: Schema.Types.ObjectId, default: null },
    clientId: { type: Schema.Types.ObjectId, default: null },
    leadScore: { type: Number, default: null },
    lastActivityAt: { type: Date, default: null },
    status: { type: String, enum: ['active', 'archived'], default: 'active' },
    erasedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);
// Duplicate detection at the database layer: one contact per phone and one per email, per workspace.
MarketingContactSchema.index({ workspaceId: 1, phoneKey: 1 }, { unique: true, partialFilterExpression: { phoneKey: { $type: 'string' } } });
MarketingContactSchema.index({ workspaceId: 1, emailKey: 1 }, { unique: true, partialFilterExpression: { emailKey: { $type: 'string' } } });
MarketingContactSchema.index({ workspaceId: 1, status: 1, createdAt: -1 });
MarketingContactSchema.index({ workspaceId: 1, tags: 1 });
MarketingContactSchema.index({ workspaceId: 1, leadId: 1 }, { sparse: true });
export default mongoose.model<IMarketingContact>('MarketingContact', MarketingContactSchema);
