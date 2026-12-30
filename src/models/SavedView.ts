import mongoose, { Document, Schema } from 'mongoose';

/**
 * Saved views — a stored filter set per person ("my open bugs", "QA queue this
 * sprint"). Handover §9. The substitute for Jira's JQL: one "Save view" button
 * on the board, backlog, list and My Tasks filter bars, and one dropdown.
 *
 * A "screen" is (scope, projectId): the board of project WEB is one screen,
 * its list is another, and My Tasks (projectId null) is a third. Names are
 * unique per person per screen, and the 50-view limit counts per screen.
 *
 * Filters are stored as the QUERY GRAMMAR, never as resolved values — so
 * `assigneeId: "me"` follows whoever opens the view and `sprintId: "active"`
 * follows the sprint. That is what makes a shared "current sprint QA queue"
 * worth sharing.
 */

export const VIEW_SCOPES = ['board', 'backlog', 'list', 'gantt', 'my_tasks'] as const;
export type ViewScope = typeof VIEW_SCOPES[number];

/** Which columns a list view shows. */
export const VIEW_COLUMNS = [
  'key', 'title', 'status', 'type', 'priority', 'assignee', 'reporter', 'project', 'sprint', 'epic',
  'milestone', 'labels', 'dueDate', 'startDate', 'estimateHours', 'remainingEstimate', 'loggedHours',
  'storyPoints', 'subtasks', 'attachments', 'comments', 'isBlocked', 'createdAt', 'updatedAt', 'completedAt',
] as const;

export const VIEW_NAME_MAX = 60;
export const VIEW_LIMIT_PER_SCREEN = 50;

export interface ISavedView extends Document {
  workspaceId: mongoose.Types.ObjectId;
  ownerId:     mongoose.Types.ObjectId;
  ownerModel:  'User' | 'TeamMember';

  /** null only for my_tasks — those views are cross-project by design. */
  projectId: mongoose.Types.ObjectId | null;
  scope:     ViewScope;

  name:    string;
  /** Lower-cased, whitespace-collapsed name: "Bugs" and " bugs " clash. */
  nameKey: string;

  /** The query-param object the screen sends, as strings in the API grammar. */
  filters: Record<string, string>;
  sort:    string | null;
  groupBy: string | null;
  columns: string[];

  isShared: boolean;
  order:    number;

  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const SavedViewSchema = new Schema<ISavedView>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownerId:     { type: Schema.Types.ObjectId, required: true, refPath: 'ownerModel' },
    ownerModel:  { type: String, enum: ['User', 'TeamMember'], required: true },

    projectId: { type: Schema.Types.ObjectId, ref: 'Project', default: null },
    scope:     { type: String, enum: VIEW_SCOPES, required: true },

    name:    { type: String, required: true, trim: true, maxlength: VIEW_NAME_MAX },
    nameKey: { type: String, required: true },

    // Mixed: the keys are whatever the task filter grammar knows, and that
    // list grows. Values are validated and stringified before they get here.
    filters: { type: Schema.Types.Mixed, default: () => ({}) },
    sort:    { type: String, default: null },
    groupBy: { type: String, default: null },
    columns: { type: [String], default: [] },

    isShared: { type: Boolean, default: false },
    order:    { type: Number,  default: 0 },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null },
  },
  { timestamps: true, minimize: false }
);

// One name per person per screen. Partial on isDeleted, so deleting a view
// frees its name immediately (handover §9: re-save under the same name).
SavedViewSchema.index(
  { workspaceId: 1, ownerId: 1, scope: 1, projectId: 1, nameKey: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false }, name: 'one_name_per_person_per_screen' },
);
// The dropdown: "my views on this screen" ∪ "the project's shared views".
SavedViewSchema.index({ workspaceId: 1, projectId: 1, scope: 1, isShared: 1, isDeleted: 1, order: 1 });

export const SavedView = mongoose.model<ISavedView>('SavedView', SavedViewSchema);

/**
 * "Open this one when I land here." Defaults are PER PERSON, not per view:
 * anyone who can see a shared view can make it their own default without
 * changing anything for anybody else. One row per person per screen, held by
 * a unique index, so setting a new default replaces the old one atomically —
 * a flag on the view could leave two defaults after two quick clicks.
 */
export interface ISavedViewDefault extends Document {
  workspaceId: mongoose.Types.ObjectId;
  userId:      mongoose.Types.ObjectId;
  projectId:   mongoose.Types.ObjectId | null;
  scope:       ViewScope;
  viewId:      mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const SavedViewDefaultSchema = new Schema<ISavedViewDefault>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    userId:      { type: Schema.Types.ObjectId, required: true },
    projectId:   { type: Schema.Types.ObjectId, ref: 'Project', default: null },
    scope:       { type: String, enum: VIEW_SCOPES, required: true },
    viewId:      { type: Schema.Types.ObjectId, ref: 'SavedView', required: true },
  },
  { timestamps: true }
);

SavedViewDefaultSchema.index(
  { workspaceId: 1, userId: 1, scope: 1, projectId: 1 },
  { unique: true, name: 'one_default_per_person_per_screen' },
);
// Clean-up when a view is deleted or un-shared.
SavedViewDefaultSchema.index({ viewId: 1 });

export const SavedViewDefault = mongoose.model<ISavedViewDefault>('SavedViewDefault', SavedViewDefaultSchema);

export default SavedView;
