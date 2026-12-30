import mongoose, { Document, Schema } from 'mongoose';

export interface IMarketingAutomationRun extends Document {
  workspaceId: mongoose.Types.ObjectId;
  automationId: mongoose.Types.ObjectId;
  automationVersion: number;
  /** Identifies the triggering event. Unique per automation → the same event can never run a workflow twice. */
  triggerEventKey: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'dry_run';
  dryRun: boolean;
  /** Only what the steps need — no message bodies kept longer than required. */
  context: Record<string, any>;
  steps: Array<{ index: number; type: string; status: 'ok' | 'failed' | 'skipped' | 'dry_run'; startedAt?: Date; finishedAt?: Date; errorCode?: string | null; note?: string | null }>;
  skipReason?: string | null;
  errorCode?: string | null;
  attempts: number;
  leaseUntil?: Date | null;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  createdAt: Date;
}
// A sub-schema, because a field literally named `type` inside an inline object is read by Mongoose as the schema type.
const StepSchema = new Schema(
  {
    index: Number,
    type: { type: String },
    status: String,
    startedAt: Date,
    finishedAt: Date,
    errorCode: { type: String, default: null },
    note: { type: String, default: null },
  },
  { _id: false },
);
const MarketingAutomationRunSchema = new Schema<IMarketingAutomationRun>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    automationId: { type: Schema.Types.ObjectId, ref: 'MarketingAutomation', required: true },
    automationVersion: { type: Number, required: true },
    triggerEventKey: { type: String, required: true },
    status: { type: String, enum: ['queued', 'running', 'succeeded', 'failed', 'skipped', 'dry_run'], default: 'queued' },
    dryRun: { type: Boolean, default: false },
    context: { type: Schema.Types.Mixed, default: {} },
    steps: { type: [StepSchema], default: [] },
    skipReason: { type: String, default: null },
    errorCode: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    leaseUntil: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
MarketingAutomationRunSchema.index({ automationId: 1, triggerEventKey: 1 }, { unique: true, partialFilterExpression: { dryRun: false } });
MarketingAutomationRunSchema.index({ automationId: 1, createdAt: -1 });
MarketingAutomationRunSchema.index({ status: 1, leaseUntil: 1, createdAt: 1 });
MarketingAutomationRunSchema.index({ workspaceId: 1, createdAt: -1 });
// Run history is operational data, not audit data: keep 90 days.
MarketingAutomationRunSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export default mongoose.model<IMarketingAutomationRun>('MarketingAutomationRun', MarketingAutomationRunSchema);
