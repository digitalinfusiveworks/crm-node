import mongoose, { Document, Schema } from 'mongoose';

/**
 * One enrolment of one CRM record into one workflow version.
 *
 * Durable by construction: all state (current step, when to wake up) lives in this document, so a restart loses
 * nothing. The worker claims a row with an atomic lease (same pattern as the email outbox) so several instances
 * are safe, and a worker that dies mid-run has its lease expire and the row is picked up again.
 */
export const EXECUTION_STATUSES = ['waiting', 'running', 'completed', 'exited', 'failed', 'cancelled'] as const;
export type ExecutionStatus = typeof EXECUTION_STATUSES[number];
export const ACTIVE_EXECUTION_STATUSES: ExecutionStatus[] = ['waiting', 'running'];

export interface IAutomationExecution extends Document {
  workspaceId: mongoose.Types.ObjectId;
  workflowId: mongoose.Types.ObjectId;
  workflowVersion: number;
  workflowName: string;
  triggerType: string;
  recordType: 'lead' | 'deal';
  recordKey: string; // `${recordType}:${id}`
  leadId?: mongoose.Types.ObjectId | null;
  dealId?: mongoose.Types.ObjectId | null;
  /** Display copy so history stays readable if the record is later renamed or removed. */
  recordName: string;
  /** workflowId + the event that caused the enrolment: the same event can never enrol twice. */
  enrollKey: string;
  eventId?: mongoose.Types.ObjectId | null;
  status: ExecutionStatus;
  currentStepId?: string | null;
  /** When the worker should next look at this execution. */
  nextRunAt: Date;
  /** When the wait the execution is in really ends (nextRunAt may be earlier: an early wake-up to re-check exit rules). */
  resumeAt?: Date | null;
  leaseUntil?: Date | null;
  stepCount: number;
  attempts: number;
  startedAt: Date;
  completedAt?: Date | null;
  exitReason?: string | null;
  failureReason?: string | null;
  testRun?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const AutomationExecutionSchema = new Schema<IAutomationExecution>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    workflowId: { type: Schema.Types.ObjectId, ref: 'AutomationWorkflow', required: true },
    workflowVersion: { type: Number, required: true },
    workflowName: { type: String, required: true },
    triggerType: { type: String, required: true },
    recordType: { type: String, enum: ['lead', 'deal'], required: true },
    recordKey: { type: String, required: true },
    leadId: { type: Schema.Types.ObjectId, default: null },
    dealId: { type: Schema.Types.ObjectId, default: null },
    recordName: { type: String, default: '' },
    enrollKey: { type: String, required: true },
    eventId: { type: Schema.Types.ObjectId, default: null },
    status: { type: String, enum: EXECUTION_STATUSES, default: 'waiting' },
    currentStepId: { type: String, default: null },
    nextRunAt: { type: Date, default: () => new Date() },
    resumeAt: { type: Date, default: null },
    leaseUntil: { type: Date, default: null },
    stepCount: { type: Number, default: 0 },
    attempts: { type: Number, default: 0 },
    startedAt: { type: Date, default: () => new Date() },
    completedAt: { type: Date, default: null },
    exitReason: { type: String, default: null },
    failureReason: { type: String, default: null },
    testRun: { type: Boolean, default: false },
  },
  { timestamps: true },
);
// The same event can never enrol the same workflow twice (redelivered webhooks, double clicks).
AutomationExecutionSchema.index({ enrollKey: 1 }, { unique: true });
// A record has at most ONE live execution per workflow.
AutomationExecutionSchema.index({ workflowId: 1, recordKey: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['waiting', 'running'] } } });
// The worker's claim query.
AutomationExecutionSchema.index({ status: 1, nextRunAt: 1 });
AutomationExecutionSchema.index({ status: 1, leaseUntil: 1 });
AutomationExecutionSchema.index({ workspaceId: 1, workflowId: 1, startedAt: -1 });
AutomationExecutionSchema.index({ workspaceId: 1, leadId: 1, startedAt: -1 });
AutomationExecutionSchema.index({ workspaceId: 1, dealId: 1, startedAt: -1 });
export default mongoose.model<IAutomationExecution>('AutomationExecution', AutomationExecutionSchema);
