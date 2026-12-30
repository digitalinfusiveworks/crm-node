import mongoose, { Document, Schema } from 'mongoose';

export interface IAutomationGraph {
  trigger: { type: string; connectionId?: string | null; config: Record<string, any> };
  conditions: Array<{ type: string; config: Record<string, any> }>;
  actions: Array<{ type: string; config: Record<string, any> }>;
}
export interface IMarketingAutomation extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  nameKey: string;
  status: 'draft' | 'published' | 'paused' | 'needs_review';
  /** The editable draft. Publishing freezes a copy into `versions`. */
  graph: IAutomationGraph;
  publishedVersion: number;
  versions: Array<{ version: number; graph: IAutomationGraph; publishedBy?: mongoose.Types.ObjectId | null; publishedAt: Date }>;
  safeguards: { cooldownSeconds: number; maxPerContactPerDay: number; maxRunsPerHour: number };
  stats: { runs: number; succeeded: number; failed: number; lastRunAt?: Date | null };
  pausedReason?: string | null;
  /** Hash of the graph that last passed a dry run. Publishing is refused unless it matches the current draft. */
  dryRunFingerprint?: string | null;
  version: number;
  isDeleted: boolean;
  createdBy: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
const GraphSchema = new Schema({ trigger: Schema.Types.Mixed, conditions: [Schema.Types.Mixed], actions: [Schema.Types.Mixed] }, { _id: false });
const MarketingAutomationSchema = new Schema<IMarketingAutomation>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    nameKey: { type: String, required: true },
    status: { type: String, enum: ['draft', 'published', 'paused', 'needs_review'], default: 'draft' },
    graph: { type: GraphSchema, default: () => ({ trigger: { type: '', config: {} }, conditions: [], actions: [] }) },
    publishedVersion: { type: Number, default: 0 },
    versions: { type: [{ version: Number, graph: GraphSchema, publishedBy: { type: Schema.Types.ObjectId, default: null }, publishedAt: { type: Date, default: Date.now }, _id: false }], default: [] },
    safeguards: {
      cooldownSeconds: { type: Number, default: 300 },
      maxPerContactPerDay: { type: Number, default: 3 },
      maxRunsPerHour: { type: Number, default: 200 },
    },
    stats: { runs: { type: Number, default: 0 }, succeeded: { type: Number, default: 0 }, failed: { type: Number, default: 0 }, lastRunAt: { type: Date, default: null } },
    pausedReason: { type: String, default: null },
    dryRunFingerprint: { type: String, default: null },
    version: { type: Number, default: 1 },
    isDeleted: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);
MarketingAutomationSchema.index({ workspaceId: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { isDeleted: false } });
MarketingAutomationSchema.index({ workspaceId: 1, status: 1 });
export default mongoose.model<IMarketingAutomation>('MarketingAutomation', MarketingAutomationSchema);
