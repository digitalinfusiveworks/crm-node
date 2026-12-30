import mongoose, { Document, Schema } from 'mongoose';

/**
 * AI generation history. Stores the model OUTPUT and metadata only — never the
 * prompt, because a prompt can carry customer messages (handover §13). Kept for the
 * workspace's `ai.historyDays` (default 30, at most 90).
 */
export interface IMarketingAiGeneration extends Document {
  workspaceId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  taskType: string;
  provider: string;
  modelName: string;
  promptChars: number;
  /** Which version of the system prompt produced this (see PROMPT_VERSIONS in aiSafety.ts). */
  promptVersion: string;
  result: string;
  status: 'ok' | 'failed';
  inputTokens?: number;
  outputTokens?: number;
  createdAt: Date;
}
const MarketingAiGenerationSchema = new Schema<IMarketingAiGeneration>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    taskType: { type: String, required: true },
    provider: { type: String, required: true },
    modelName: { type: String, required: true },
    promptChars: { type: Number, default: 0 },
    promptVersion: { type: String, default: 'unversioned' },
    result: { type: String, default: '' },
    status: { type: String, enum: ['ok', 'failed'], default: 'ok' },
    inputTokens: Number,
    outputTokens: Number,
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
MarketingAiGenerationSchema.index({ workspaceId: 1, userId: 1, createdAt: -1 });
// Hard ceiling of 90 days; each workspace's own `ai.historyDays` (default 30) is enforced earlier by the maintenance job.
MarketingAiGenerationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export default mongoose.model<IMarketingAiGeneration>('MarketingAiGeneration', MarketingAiGenerationSchema);
