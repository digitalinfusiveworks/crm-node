import mongoose, { Document, Schema } from 'mongoose';
import {
  PROJECT_TEMPLATES, STATUS_CATEGORIES,
  type ProjectTemplate, type StatusCategory,
} from '../config/projectTemplates';

export const PROJECT_STATUSES = ['planning', 'active', 'on_hold', 'completed', 'cancelled'] as const;
export type ProjectStatus = typeof PROJECT_STATUSES[number];

export const PROJECT_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type ProjectPriority = typeof PROJECT_PRIORITIES[number];

export const PROJECT_ROLES = ['manager', 'member', 'viewer'] as const;
export type ProjectRole = typeof PROJECT_ROLES[number];

export const PROJECT_VISIBILITIES = ['workspace', 'members'] as const;
export type ProjectVisibility = typeof PROJECT_VISIBILITIES[number];

export const BILLING_MODELS = ['none', 'fixed', 'hourly', 'retainer'] as const;
export type BillingModel = typeof BILLING_MODELS[number];

export const SWIMLANES = ['none', 'assignee', 'epic', 'story', 'priority'] as const;
export type Swimlane = typeof SWIMLANES[number];

// ─── Sub-documents ──────────────────────────────────────────────────────────

/**
 * A board column. `category` is the important field — see
 * config/projectTemplates.ts for why the human label is never load-bearing.
 */
export interface ITaskStatus {
  key:      string;
  label:    string;
  color:    string;
  order:    number;
  category: StatusCategory;
  /** Soft by default — the column warns, the move still succeeds. See settings.enforceWipLimit. */
  wipLimit?: number | null;
}

const TaskStatusSchema = new Schema<ITaskStatus>(
  {
    key:      { type: String, required: true, trim: true },
    label:    { type: String, required: true, trim: true },
    color:    { type: String, default: '#94A3B8', trim: true },
    order:    { type: Number, required: true },
    category: { type: String, enum: STATUS_CATEGORIES, required: true },
    wipLimit: { type: Number, default: null, min: 1 },
  },
  { _id: false }
);

export interface IProjectMember {
  memberId:    mongoose.Types.ObjectId;
  memberModel: 'User' | 'TeamMember';
  projectRole: ProjectRole;
  addedAt:     Date;
}

const ProjectMemberSchema = new Schema<IProjectMember>(
  {
    memberId:    { type: Schema.Types.ObjectId, refPath: 'members.memberModel', required: true },
    memberModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    projectRole: { type: String, enum: PROJECT_ROLES, default: 'member' },
    addedAt:     { type: Date, default: () => new Date() },
  },
  { _id: false }
);

/**
 * A team working on this project (Tech, SEO, Marketing...). Tasks belong to ONE
 * of these teams and are keyed from it — CWD-TECH-1, CWD-SEO-1 — each team
 * with its own atomic counter. Sprints are per team too, so two teams can run
 * different sprint cadences in the same project.
 */
export interface IProjectTeam {
  teamId:  mongoose.Types.ObjectId; // ref EmployeeTeam
  /** Short code used in task keys. Immutable once the team has tasks. */
  key:     string;
  /** Atomic counter backing CWD-TECH-<n>. */
  taskSeq: number;
  addedAt: Date;
}

const ProjectTeamSchema = new Schema<IProjectTeam>(
  {
    teamId:  { type: Schema.Types.ObjectId, ref: 'EmployeeTeam', required: true },
    key:     { type: String, required: true, trim: true, uppercase: true },
    taskSeq: { type: Number, default: 0, min: 0 },
    addedAt: { type: Date, default: () => new Date() },
  },
  { _id: false }
);

export interface IProjectActivity {
  at:     Date;
  text:   string;
  actor?: string;
  /**
   * Deliberately NOT a strict enum — same choice the Client model made.
   * Tasks, Sprints, TimeLogs and Invoices will each log their own activity
   * types here later without needing a schema migration on this model.
   */
  type?:  string;
}

const ProjectActivitySchema = new Schema<IProjectActivity>(
  {
    at:    { type: Date, default: () => new Date() },
    text:  { type: String, required: true, trim: true },
    actor: { type: String },
    type:  { type: String },
  },
  { _id: false }
);

export interface ICustomField {
  key:   string;
  label: string;
  value: string;
}

const CustomFieldSchema = new Schema<ICustomField>(
  { key: String, label: String, value: String },
  { _id: false }
);

// ─── Document ───────────────────────────────────────────────────────────────

export interface IProject extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name: string;
  /** Short code (e.g. "WEB") backing human-readable task keys "WEB-142". Immutable after creation. */
  key: string;
  description?: string;

  template: ProjectTemplate;
  settings: {
    enableSprints:       boolean;
    enableGantt:         boolean;
    enableTimeTracking:  boolean;
    enableStoryPoints:   boolean;
    enableDependencies:  boolean;
    requireTimeApproval: boolean;
    enforceWipLimit:     boolean;
  };

  status:   ProjectStatus;
  priority: ProjectPriority;

  clientId?:     mongoose.Types.ObjectId | null;
  sourceDealId?: mongoose.Types.ObjectId | null;

  ownerId:    mongoose.Types.ObjectId;
  ownerModel: 'User' | 'TeamMember';
  members:    IProjectMember[];
  /** Teams on this project. Empty = a team-less project (keys stay WEB-142). */
  teams:      IProjectTeam[];

  /** Used when a task is created with no assignee. */
  defaultAssigneeId?:    mongoose.Types.ObjectId | null;
  defaultAssigneeModel?: 'User' | 'TeamMember' | null;

  startDate?:     Date | null;
  dueDate?:       Date | null;
  actualEndDate?: Date | null;

  taskStatuses: ITaskStatus[];
  boardConfig: {
    defaultSwimlane: Swimlane;
    cardFields:      string[];
    quickFilters:    any[];
  };

  billing: {
    billable:       boolean;
    model:          BillingModel;
    amount?:        number | null;
    estimatedHours?: number | null;
  };

  visibility: ProjectVisibility;

  /** Cached % complete. Recomputed on task writes and by a nightly reconcile job. */
  progress: number;
  /** Atomic counter backing the WEB-142 task keys. */
  taskSeq: number;

  tags: string[];
  customFields: ICustomField[];
  activity: IProjectActivity[];

  lastActivityAt: Date;

  isArchived: boolean;
  archivedAt?: Date | null;
  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const ProjectSchema = new Schema<IProject>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name:        { type: String, required: true, trim: true },
    key:         { type: String, required: true, trim: true, uppercase: true },
    description: { type: String, trim: true },

    template: { type: String, enum: PROJECT_TEMPLATES, default: 'standard' },
    settings: {
      enableSprints:       { type: Boolean, default: false },
      enableGantt:         { type: Boolean, default: false },
      enableTimeTracking:  { type: Boolean, default: true  },
      enableStoryPoints:   { type: Boolean, default: false },
      enableDependencies:  { type: Boolean, default: false },
      requireTimeApproval: { type: Boolean, default: true  },
      enforceWipLimit:     { type: Boolean, default: false },
    },

    status:   { type: String, enum: PROJECT_STATUSES,   default: 'planning' },
    priority: { type: String, enum: PROJECT_PRIORITIES, default: 'medium'   },

    clientId:     { type: Schema.Types.ObjectId, ref: 'Client', default: null },
    sourceDealId: { type: Schema.Types.ObjectId, ref: 'Deal',   default: null },

    ownerId:    { type: Schema.Types.ObjectId, refPath: 'ownerModel', required: true },
    ownerModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    members:    { type: [ProjectMemberSchema], default: [] },
    teams:      { type: [ProjectTeamSchema], default: [] },

    defaultAssigneeId:    { type: Schema.Types.ObjectId, refPath: 'defaultAssigneeModel', default: null },
    defaultAssigneeModel: { type: String, enum: ['User', 'TeamMember', null], default: null },

    startDate:     { type: Date, default: null },
    dueDate:       { type: Date, default: null },
    actualEndDate: { type: Date, default: null },

    taskStatuses: { type: [TaskStatusSchema], default: [] },
    boardConfig: {
      defaultSwimlane: { type: String, enum: SWIMLANES, default: 'none' },
      cardFields:      { type: [String], default: ['key', 'assignee', 'priority', 'dueDate', 'labels'] },
      quickFilters:    { type: [Schema.Types.Mixed], default: [] },
    },

    billing: {
      billable:       { type: Boolean, default: false },
      model:          { type: String, enum: BILLING_MODELS, default: 'none' },
      amount:         { type: Number, default: null, min: 0 },
      estimatedHours: { type: Number, default: null, min: 0 },
    },

    // Open by default, private by exception. The reverse would make every new
    // project invisible to the people who need to find it.
    visibility: { type: String, enum: PROJECT_VISIBILITIES, default: 'workspace' },

    progress: { type: Number, default: 0, min: 0, max: 100 },
    taskSeq:  { type: Number, default: 0, min: 0 },

    tags:         { type: [String], default: [] },
    customFields: { type: [CustomFieldSchema], default: [] },
    activity:     { type: [ProjectActivitySchema], default: [] },

    lastActivityAt: { type: Date, default: () => new Date() },

    isArchived: { type: Boolean, default: false },
    archivedAt: { type: Date,    default: null  },
    isDeleted:  { type: Boolean, default: false },
    deletedAt:  { type: Date,    default: null  },
  },
  { timestamps: true }
);

// One live project key per workspace. Partial so a deleted project's key frees
// up for reuse — same pattern as Client.companyNameKey and Role.name.
ProjectSchema.index(
  { workspaceId: 1, key: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);

ProjectSchema.index({ workspaceId: 1, isDeleted: 1, isArchived: 1 });
ProjectSchema.index({ workspaceId: 1, status: 1 });
ProjectSchema.index({ workspaceId: 1, clientId: 1 });
ProjectSchema.index({ workspaceId: 1, 'members.memberId': 1 });
ProjectSchema.index({ workspaceId: 1, 'teams.teamId': 1 });
ProjectSchema.index({ workspaceId: 1, lastActivityAt: -1 });

export default mongoose.model<IProject>('Project', ProjectSchema);
