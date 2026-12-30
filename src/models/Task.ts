import mongoose, { Document, Schema } from 'mongoose';
import { STATUS_CATEGORIES, type StatusCategory } from '../config/projectTemplates';

/**
 * Three fixed hierarchy levels, enforced by `type`:
 *
 *   epic ─┬─ story / task / bug ─┬─ subtask
 *         │                      └─ subtask
 *         └─ story / task / bug ─── subtask
 *
 * No arbitrary nesting. The first draft of this model let `parentTaskId` carry
 * both relationships with nothing enforcing which, which works right up until
 * someone makes a subtask of a subtask and every rollup, board count and
 * progress bar starts double-counting. The rules are enforced in the
 * controller (422), not just discouraged in the UI.
 */
export const TASK_TYPES = ['task', 'subtask', 'story', 'bug', 'epic'] as const;
export type TaskType = typeof TASK_TYPES[number];

/** Types that may sit directly under an epic. */
export const MID_LEVEL_TYPES: TaskType[] = ['task', 'story', 'bug'];

export const TASK_PRIORITIES = ['lowest', 'low', 'medium', 'high', 'urgent'] as const;
export type TaskPriority = typeof TASK_PRIORITIES[number];

export interface IChecklistItem {
  _id?:  mongoose.Types.ObjectId;
  text:  string;
  done:  boolean;
  doneAt?: Date | null;
}

const ChecklistItemSchema = new Schema<IChecklistItem>(
  {
    text:   { type: String, required: true, trim: true },
    done:   { type: Boolean, default: false },
    doneAt: { type: Date, default: null },
  },
  { _id: true }
);

export interface ITaskActivity {
  at:     Date;
  text:   string;
  actor?: string;
  type?:  string;
}

const TaskActivitySchema = new Schema<ITaskActivity>(
  {
    at:    { type: Date, default: () => new Date() },
    text:  { type: String, required: true, trim: true },
    actor: { type: String },
    type:  { type: String },
  },
  { _id: false }
);

/** A link from a task to a CRM record — the thing that makes this part of a CRM. */
export interface IRelatedRecord {
  module:   string;                       // lead | deal | client | supportTicket
  entityId: mongoose.Types.ObjectId;
  addedAt:  Date;
}

const RelatedRecordSchema = new Schema<IRelatedRecord>(
  {
    module:   { type: String, required: true, trim: true },
    entityId: { type: Schema.Types.ObjectId, required: true },
    addedAt:  { type: Date, default: () => new Date() },
  },
  { _id: false }
);

export const RELATED_MODULES = ['lead', 'deal', 'client', 'supportTicket'] as const;

export interface ITask extends Document {
  workspaceId: mongoose.Types.ObjectId;
  projectId:   mongoose.Types.ObjectId;

  /**
   * The project team this task belongs to (project.teams[].teamId), or null on a
   * team-less project. Decides the key prefix and who it can be assigned to.
   */
  teamId?: mongoose.Types.ObjectId | null;

  /** "WEB-142" (no teams) or "WEB-TECH-7" — project.key [+ team key] + an atomic $inc. */
  key: string;
  /**
   * Keys this task used to have, after being moved between projects. A moved
   * task is RE-KEYED (so the key never lies about where it lives) and the old
   * key is kept here so every shared link, comment reference and bookmark
   * still resolves. Cheap now; impossible to retrofit once links are out.
   */
  previousKeys: string[];

  title: string;
  description?: string;

  type: TaskType;

  /** A key from project.taskStatuses. `statusCategory` is denormalised so reports never join. */
  status: string;
  statusCategory: StatusCategory;

  priority: TaskPriority;

  assigneeId?:    mongoose.Types.ObjectId | null;
  assigneeModel?: 'User' | 'TeamMember' | null;
  /**
   * Everyone the task is assigned to. `assigneeId`/`assigneeModel` always mirror
   * assignees[0] (the "primary"), so board lanes, the Unassigned filter, exports
   * and reminders keep working unchanged. Tasks created before multi-assign have
   * an empty list and just the primary - readers treat that as a list of one.
   */
  assignees?: { memberId: mongoose.Types.ObjectId; memberModel: 'User' | 'TeamMember' }[];
  reporterId:     mongoose.Types.ObjectId;
  reporterModel:  'User' | 'TeamMember';

  parentTaskId?: mongoose.Types.ObjectId | null;
  /** Cached so a parent's progress bar doesn't need a sub-query per card. */
  subtaskCount: number;
  subtasksDone: number;

  sprintId?: mongoose.Types.ObjectId | null;
  milestoneId?: mongoose.Types.ObjectId | null;

  /** Global-per-project fractional rank. See utils/lexoRank.ts. */
  order: string;

  startDate?:   Date | null;
  dueDate?:     Date | null;
  completedAt?: Date | null;

  estimateHours?:  number | null;
  /** What's left, not what was originally guessed — an hours burndown is dishonest without it. */
  remainingEstimate?: number | null;
  storyPoints?:    number | null;
  /** Cached sum of TimeLog minutes ÷ 60, including subtasks. */
  loggedHours: number;

  labels: string[];
  checklist: IChecklistItem[];

  isBlocked: boolean;
  blockedReason?: string;

  relatedRecords: IRelatedRecord[];

  commentCount: number;
  attachmentCount: number;

  activity: ITaskActivity[];

  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const TaskSchema = new Schema<ITask>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User',    required: true },
    projectId:   { type: Schema.Types.ObjectId, ref: 'Project', required: true },

    teamId:       { type: Schema.Types.ObjectId, ref: 'EmployeeTeam', default: null },

    key:          { type: String, required: true, trim: true, uppercase: true },
    previousKeys: { type: [String], default: [] },

    title:       { type: String, required: true, trim: true },
    description: { type: String, trim: true },

    type: { type: String, enum: TASK_TYPES, default: 'task' },

    status:         { type: String, required: true, trim: true },
    statusCategory: { type: String, enum: STATUS_CATEGORIES, required: true },

    priority: { type: String, enum: TASK_PRIORITIES, default: 'medium' },

    assigneeId:    { type: Schema.Types.ObjectId, refPath: 'assigneeModel', default: null },
    assigneeModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    assignees: {
      type: [new Schema(
        {
          memberId:    { type: Schema.Types.ObjectId, refPath: 'assignees.memberModel', required: true },
          memberModel: { type: String, enum: ['User', 'TeamMember'], required: true },
        },
        { _id: false },
      )],
      default: [],
    },
    reporterId:    { type: Schema.Types.ObjectId, refPath: 'reporterModel', required: true },
    reporterModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    parentTaskId: { type: Schema.Types.ObjectId, ref: 'Task', default: null },
    subtaskCount: { type: Number, default: 0, min: 0 },
    subtasksDone: { type: Number, default: 0, min: 0 },

    sprintId:    { type: Schema.Types.ObjectId, ref: 'Sprint',    default: null },
    milestoneId: { type: Schema.Types.ObjectId, ref: 'Milestone', default: null },

    order: { type: String, required: true },

    startDate:   { type: Date, default: null },
    dueDate:     { type: Date, default: null },
    completedAt: { type: Date, default: null },

    estimateHours:     { type: Number, default: null, min: 0 },
    remainingEstimate: { type: Number, default: null, min: 0 },
    storyPoints:       { type: Number, default: null, min: 0 },
    loggedHours:       { type: Number, default: 0,    min: 0 },

    labels:    { type: [String], default: [] },
    checklist: { type: [ChecklistItemSchema], default: [] },

    isBlocked:     { type: Boolean, default: false },
    blockedReason: { type: String, trim: true },

    relatedRecords: { type: [RelatedRecordSchema], default: [] },

    commentCount:    { type: Number, default: 0, min: 0 },
    attachmentCount: { type: Number, default: 0, min: 0 },

    activity: { type: [TaskActivitySchema], default: [] },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// Every task query is scoped to one project (projectId is required on the list
// endpoint), so every index leads with { workspaceId, projectId } and no query
// can degrade into an unbounded collection scan.
TaskSchema.index({ workspaceId: 1, projectId: 1, isDeleted: 1, order: 1 });
TaskSchema.index({ workspaceId: 1, projectId: 1, status: 1, order: 1 });
TaskSchema.index({ workspaceId: 1, projectId: 1, sprintId: 1, order: 1 });
TaskSchema.index({ workspaceId: 1, projectId: 1, parentTaskId: 1 });
TaskSchema.index({ workspaceId: 1, projectId: 1, teamId: 1, isDeleted: 1, order: 1 });
// My Tasks is the one cross-project list; it's bounded by assignee, not project.
TaskSchema.index({ workspaceId: 1, assigneeId: 1, isDeleted: 1, dueDate: 1 });
TaskSchema.index({ workspaceId: 1, 'assignees.memberId': 1, isDeleted: 1 });
TaskSchema.index({ workspaceId: 1, key: 1 });
TaskSchema.index({ workspaceId: 1, previousKeys: 1 });
TaskSchema.index({ workspaceId: 1, 'relatedRecords.module': 1, 'relatedRecords.entityId': 1 });
TaskSchema.index({ title: 'text', description: 'text' });

export default mongoose.model<ITask>('Task', TaskSchema);
