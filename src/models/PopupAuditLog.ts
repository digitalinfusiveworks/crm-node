import mongoose, { Document, Schema } from 'mongoose';

// Audit trail for Popup Forms (handover §33 "Audit logging"): admin actions
// (create/update/publish/pause/archive/delete/duplicate, settings changes,
// key rotation, submission delete/export/assign) and rejected public
// submissions (rate limit, spam, captcha, origin). Kept 1 year.

export interface IPopupAuditLog extends Document {
  workspaceId: mongoose.Types.ObjectId;
  action: string;
  entityType: 'popup' | 'campaign' | 'template' | 'submission' | 'settings' | 'public';
  entityId?: mongoose.Types.ObjectId | null;
  actorId?: mongoose.Types.ObjectId | null;
  actorModel?: 'User' | 'TeamMember' | null;
  actorName: string;
  details: Record<string, any>;
  createdAt: Date;
}

const PopupAuditLogSchema = new Schema<IPopupAuditLog>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    action:      { type: String, required: true },
    entityType:  { type: String, enum: ['popup', 'campaign', 'template', 'submission', 'settings', 'public'], required: true },
    entityId:    { type: Schema.Types.ObjectId, default: null },
    actorId:     { type: Schema.Types.ObjectId, default: null },
    actorModel:  { type: String, enum: ['User', 'TeamMember', null], default: null },
    actorName:   { type: String, default: '' },
    details:     { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

PopupAuditLogSchema.index({ workspaceId: 1, createdAt: -1 });
PopupAuditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 3600 });

export default mongoose.model<IPopupAuditLog>('PopupAuditLog', PopupAuditLogSchema);
