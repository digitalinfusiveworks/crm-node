import mongoose, { Document, Schema } from 'mongoose';

export interface IMarketingWhatsAppTemplate extends Document {
  workspaceId: mongoose.Types.ObjectId;
  connectionId: mongoose.Types.ObjectId;
  providerTemplateId: string;
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION' | 'UNKNOWN';
  /** Straight from the provider. Only APPROVED can be sent. */
  status: string;
  components: any[];
  /** Placeholders found in the components, e.g. [{ component: 'BODY', index: 1 }]. */
  variables: Array<{ component: string; index: number }>;
  qualityScore?: string | null;
  rejectedReason?: string | null;
  syncedAt: Date;
}
const VariableSchema = new Schema({ component: { type: String, required: true }, index: { type: Number, required: true } }, { _id: false });
const MarketingWhatsAppTemplateSchema = new Schema<IMarketingWhatsAppTemplate>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'MarketingConnection', required: true },
    providerTemplateId: { type: String, required: true },
    name: { type: String, required: true },
    language: { type: String, required: true },
    category: { type: String, enum: ['MARKETING', 'UTILITY', 'AUTHENTICATION', 'UNKNOWN'], default: 'UNKNOWN' },
    status: { type: String, default: 'PENDING' },
    components: { type: Schema.Types.Mixed, default: () => [] },
    variables: { type: [VariableSchema], default: [] },
    qualityScore: { type: String, default: null },
    rejectedReason: { type: String, default: null },
    syncedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);
MarketingWhatsAppTemplateSchema.index({ workspaceId: 1, connectionId: 1, name: 1, language: 1 }, { unique: true });
MarketingWhatsAppTemplateSchema.index({ workspaceId: 1, status: 1 });
export default mongoose.model<IMarketingWhatsAppTemplate>('MarketingWhatsAppTemplate', MarketingWhatsAppTemplateSchema);
