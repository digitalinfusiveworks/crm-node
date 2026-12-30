import mongoose, { Document, Schema } from 'mongoose';

/**
 * CRM Automation & Engagement — workflow definition (the editable DRAFT).
 *
 * Activating a workflow freezes a copy of {trigger, steps, entry, exit} into AutomationWorkflowVersion; the engine
 * only ever runs frozen versions, so editing a draft can never change an execution that is already running
 * (version policy: an execution finishes on the version it started with).
 */
export const WORKFLOW_STATUSES = ['draft', 'active', 'paused', 'archived'] as const;
export type WorkflowStatus = typeof WORKFLOW_STATUSES[number];

export interface IWorkflowStep {
  id: string;
  type: string;
  title: string;
  config: Record<string, any>;
}
export interface IWorkflowDefinition {
  trigger: { type: string; config: Record<string, any>; filters: Record<string, any> };
  steps: IWorkflowStep[];
  entry: { reentry: 'never' | 'after_completion' | 'always'; cooldownDays: number };
  exit: { onResponse: boolean; onDealClosed: boolean; onStatuses: string[] };
}

export interface IAutomationWorkflow extends Document, IWorkflowDefinition {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  nameKey: string;
  description: string;
  status: WorkflowStatus;
  /** Bumped on every save of the draft (optimistic concurrency). */
  revision: number;
  /** Last frozen version number (0 = never activated). */
  publishedVersion: number;
  /** Fingerprint of the draft at the moment it was last published; differs → "unpublished changes". */
  publishedFingerprint?: string | null;
  /** Trigger type of the FROZEN version — what the engine matches events against (the draft trigger may differ). */
  publishedTriggerType?: string | null;
  recipeKey?: string | null;
  createdBy?: mongoose.Types.ObjectId | null;
  createdByModel?: 'User' | 'TeamMember' | null;
  createdByName?: string | null;
  updatedBy?: mongoose.Types.ObjectId | null;
  updatedByName?: string | null;
  activatedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const StepSchema = new Schema({
  id: { type: String, required: true },
  type: { type: String, required: true },
  title: { type: String, default: '' },
  config: { type: Schema.Types.Mixed, default: () => ({}) },
}, { _id: false });

const AutomationWorkflowSchema = new Schema<IAutomationWorkflow>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    nameKey: { type: String, required: true },
    description: { type: String, default: '', maxlength: 500 },
    status: { type: String, enum: WORKFLOW_STATUSES, default: 'draft' },
    revision: { type: Number, default: 1 },
    publishedVersion: { type: Number, default: 0 },
    publishedFingerprint: { type: String, default: null },
    publishedTriggerType: { type: String, default: null },
    recipeKey: { type: String, default: null },
    trigger: {
      type: { type: String, required: true },
      config: { type: Schema.Types.Mixed, default: () => ({}) },
      filters: { type: Schema.Types.Mixed, default: () => ({}) },
    },
    steps: { type: [StepSchema], default: [] },
    entry: {
      reentry: { type: String, enum: ['never', 'after_completion', 'always'], default: 'after_completion' },
      cooldownDays: { type: Number, default: 30 },
    },
    exit: {
      onResponse: { type: Boolean, default: true },
      onDealClosed: { type: Boolean, default: true },
      onStatuses: { type: [String], default: () => ['Converted', 'Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead'] },
    },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    createdByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    createdByName: { type: String, default: null },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
    updatedByName: { type: String, default: null },
    activatedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
AutomationWorkflowSchema.index({ workspaceId: 1, status: 1, publishedTriggerType: 1 });
AutomationWorkflowSchema.index({ status: 1, publishedTriggerType: 1 });
// Names are unique among workflows that aren't archived. MongoDB refuses $ne / $not / $nin in a partial index, so list the statuses.
AutomationWorkflowSchema.index(
  { workspaceId: 1, nameKey: 1 },
  { unique: true, partialFilterExpression: { status: { $in: WORKFLOW_STATUSES.filter((s) => s !== 'archived') } } },
);
export default mongoose.model<IAutomationWorkflow>('AutomationWorkflow', AutomationWorkflowSchema);
