import mongoose, { Document, Schema } from 'mongoose';

// Workspace-level Popup Forms settings (handover §30) + the workspace's
// public key. The key (pk_…) is what the website script carries instead of
// the workspace's ObjectId, so the snippet never exposes an internal id and
// can be rotated if it leaks. One row per workspace, created lazily.

export interface IPopupSettings extends Document {
  workspaceId: mongoose.Types.ObjectId;
  publicKey: string;
  settings: any; // shape: defaultSettings() in config/popupForms.ts
  teamCursors: Record<string, string>; // departmentId → last TeamMember assigned (team round robin)
  updatedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const PopupSettingsSchema = new Schema<IPopupSettings>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    publicKey:   { type: String, required: true },
    settings:    { type: Schema.Types.Mixed, default: () => ({}) },
    teamCursors: { type: Schema.Types.Mixed, default: () => ({}) },
    updatedBy:   { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, minimize: false },
);

PopupSettingsSchema.index({ workspaceId: 1 }, { unique: true });
PopupSettingsSchema.index({ publicKey: 1 }, { unique: true });

export default mongoose.model<IPopupSettings>('PopupSettings', PopupSettingsSchema);
