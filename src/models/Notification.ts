import mongoose, { Document, Schema } from 'mongoose';

// A single collection covers both notification types:
//  - source: 'push'     → sent by a SuperAdmin to one/many workspaces
//  - source: 'activity' → system-generated from something happening inside a workspace
//
// recipientType decides how a notification is targeted:
//  - 'user'          → a single specific person (owner or team member) — recipientIds has exactly one id
//  - 'explicit-list'  → a small, known set of people (e.g. assignee + watchers of a record)
//  - 'workspace-all'  → everyone in one workspace (workspaceId set)
//  - 'selected-workspaces' → everyone in each workspace listed in targetWorkspaceIds
//  - 'broadcast-all'  → every workspace on the platform
//
// For the fan-out types (workspace-all / selected-workspaces / broadcast-all) we deliberately
// store ONE document, not one per recipient — NotificationRead tracks who has opened it.
export type NotificationSource = 'push' | 'activity';
export type NotificationRecipientType =
  | 'user'
  | 'explicit-list'
  | 'workspace-all'
  | 'selected-workspaces'
  | 'broadcast-all';

export interface INotificationMeta {
  module?: string;   // e.g. 'lead', 'deal', 'supportTicket', 'leaveRequest', 'attendanceCorrection', 'form'
  entityId?: string;
  event?: string;    // e.g. 'assigned', 'stage-changed', 'comment-added'
}

export interface INotification extends Document {
  workspaceId?: mongoose.Types.ObjectId;       // undefined only for broadcast-all
  recipientType: NotificationRecipientType;
  recipientIds?: mongoose.Types.ObjectId[];    // used by 'user' (1 entry) and 'explicit-list' (N entries)
  targetWorkspaceIds?: mongoose.Types.ObjectId[]; // used by 'selected-workspaces'

  source: NotificationSource;
  senderType: 'superadmin' | 'system';
  senderId?: mongoose.Types.ObjectId;          // SuperAdmin id, set when source = 'push'

  title: string;
  message: string;
  link?: string;
  meta?: INotificationMeta;

  createdAt: Date;
  updatedAt: Date;
}

const NotificationSchema = new Schema<INotification>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', default: null },

    recipientType: {
      type: String,
      enum: ['user', 'explicit-list', 'workspace-all', 'selected-workspaces', 'broadcast-all'],
      required: true,
    },
    recipientIds:       { type: [Schema.Types.ObjectId], default: undefined },
    targetWorkspaceIds: { type: [Schema.Types.ObjectId], default: undefined },

    source:     { type: String, enum: ['push', 'activity'], required: true },
    senderType: { type: String, enum: ['superadmin', 'system'], required: true },
    senderId:   { type: Schema.Types.ObjectId, ref: 'SuperAdmin', default: null },

    title:   { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true },
    link:    { type: String, default: null },
    meta: {
      module:   { type: String, default: null },
      entityId: { type: String, default: null },
      event:    { type: String, default: null },
    },
  },
  { timestamps: true }
);

// Feed queries: "give me notifications targeted at me/my workspace, newest first"
NotificationSchema.index({ recipientIds: 1, createdAt: -1 });
NotificationSchema.index({ workspaceId: 1, createdAt: -1 });
NotificationSchema.index({ recipientType: 1, createdAt: -1 });
NotificationSchema.index({ targetWorkspaceIds: 1, createdAt: -1 });

export default mongoose.model<INotification>('Notification', NotificationSchema);
