import mongoose, { Document, Schema } from 'mongoose';

/**
 * Links a CRM outcome (a lead) to the marketing touch that produced it (handover §12).
 * `method` is honest about how sure we are: 'deterministic' = a click or a DM we can
 * point at, 'modeled' = inferred, 'unknown' = no touch could be identified.
 */
export interface IMarketingAttribution extends Document {
  workspaceId: mongoose.Types.ObjectId;
  leadId?: mongoose.Types.ObjectId | null;
  contactId?: mongoose.Types.ObjectId | null;
  conversationId?: mongoose.Types.ObjectId | null;
  campaignId?: mongoose.Types.ObjectId | null;
  postId?: mongoose.Types.ObjectId | null;
  connectionId?: mongoose.Types.ObjectId | null;
  provider?: string | null;
  method: 'deterministic' | 'modeled' | 'unknown';
  utm: { source?: string; medium?: string; campaign?: string; content?: string; term?: string };
  occurredAt: Date;
}
const MarketingAttributionSchema = new Schema<IMarketingAttribution>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    leadId: { type: Schema.Types.ObjectId, default: null },
    contactId: { type: Schema.Types.ObjectId, default: null },
    conversationId: { type: Schema.Types.ObjectId, default: null },
    campaignId: { type: Schema.Types.ObjectId, default: null },
    postId: { type: Schema.Types.ObjectId, default: null },
    connectionId: { type: Schema.Types.ObjectId, default: null },
    provider: { type: String, default: null },
    method: { type: String, enum: ['deterministic', 'modeled', 'unknown'], default: 'unknown' },
    utm: { source: String, medium: String, campaign: String, content: String, term: String },
    occurredAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);
MarketingAttributionSchema.index({ workspaceId: 1, occurredAt: -1 });
MarketingAttributionSchema.index({ workspaceId: 1, campaignId: 1, occurredAt: -1 });
MarketingAttributionSchema.index({ workspaceId: 1, leadId: 1 }, { unique: true, partialFilterExpression: { leadId: { $type: 'objectId' } } });
export default mongoose.model<IMarketingAttribution>('MarketingAttribution', MarketingAttributionSchema);
