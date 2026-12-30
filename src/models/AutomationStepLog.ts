import mongoose, { Document, Schema } from 'mongoose';

/** One row per executed node ("every node execution is recorded"). */
export interface IAutomationStepLog extends Document {
  workspaceId: mongoose.Types.ObjectId;
  executionId: mongoose.Types.ObjectId;
  workflowId: mongoose.Types.ObjectId;
  workflowVersion: number;
  leadId?: mongoose.Types.ObjectId | null;
  dealId?: mongoose.Types.ObjectId | null;
  stepId: string;
  stepType: string;
  title: string;
  seq: number;
  status: 'success' | 'skipped' | 'failed' | 'waiting' | 'retrying';
  detail?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  at: Date;
}
const S = new Schema<IAutomationStepLog>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    executionId: { type: Schema.Types.ObjectId, ref: 'AutomationExecution', required: true },
    workflowId: { type: Schema.Types.ObjectId, required: true },
    workflowVersion: { type: Number, required: true },
    leadId: { type: Schema.Types.ObjectId, default: null },
    dealId: { type: Schema.Types.ObjectId, default: null },
    stepId: { type: String, required: true },
    stepType: { type: String, required: true },
    title: { type: String, default: '' },
    seq: { type: Number, required: true },
    status: { type: String, enum: ['success', 'skipped', 'failed', 'waiting', 'retrying'], required: true },
    detail: { type: String, default: null },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
    at: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);
S.index({ executionId: 1, seq: 1, at: 1 });
S.index({ workspaceId: 1, workflowId: 1, stepId: 1, status: 1 });
export default mongoose.model<IAutomationStepLog>('AutomationStepLog', S);
