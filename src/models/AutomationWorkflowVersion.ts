import mongoose, { Document, Schema } from 'mongoose';
import { IWorkflowDefinition } from './AutomationWorkflow';

/** Immutable snapshot of a workflow at activation. Executions run (and keep running) on the version they started with. */
export interface IAutomationWorkflowVersion extends Document {
  workspaceId: mongoose.Types.ObjectId;
  workflowId: mongoose.Types.ObjectId;
  version: number;
  name: string;
  definition: IWorkflowDefinition;
  publishedAt: Date;
  publishedBy?: mongoose.Types.ObjectId | null;
  publishedByName?: string | null;
  note?: string | null;
}
const Schema_ = new Schema<IAutomationWorkflowVersion>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    workflowId: { type: Schema.Types.ObjectId, ref: 'AutomationWorkflow', required: true },
    version: { type: Number, required: true },
    name: { type: String, required: true },
    definition: { type: Schema.Types.Mixed, required: true },
    publishedAt: { type: Date, default: () => new Date() },
    publishedBy: { type: Schema.Types.ObjectId, default: null },
    publishedByName: { type: String, default: null },
    note: { type: String, default: null },
  },
  { timestamps: false },
);
Schema_.index({ workflowId: 1, version: 1 }, { unique: true });
Schema_.index({ workspaceId: 1, workflowId: 1 });
export default mongoose.model<IAutomationWorkflowVersion>('AutomationWorkflowVersion', Schema_);
