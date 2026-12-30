import mongoose, { Document, Schema } from 'mongoose';

// popup_publishments (handover §23.11) — one row per publish, holding the
// exact config that went live. Powers version history and "restore this
// version into the draft".

export interface IPopupPublishment extends Document {
  workspaceId: mongoose.Types.ObjectId;
  popupId: mongoose.Types.ObjectId;
  version: number;
  status: 'published' | 'superseded';
  publishedAt: Date;
  publishedBy: mongoose.Types.ObjectId;
  publishedByModel: 'User' | 'TeamMember';
  publishedByName: string;
  configSnapshot: any;
  createdAt: Date;
}

const PopupPublishmentSchema = new Schema<IPopupPublishment>(
  {
    workspaceId:      { type: Schema.Types.ObjectId, required: true },
    popupId:          { type: Schema.Types.ObjectId, ref: 'PopupForm', required: true },
    version:          { type: Number, required: true },
    status:           { type: String, enum: ['published', 'superseded'], default: 'published' },
    publishedAt:      { type: Date, default: () => new Date() },
    publishedBy:      { type: Schema.Types.ObjectId, required: true },
    publishedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    publishedByName:  { type: String, default: '' },
    configSnapshot:   { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false },
);

PopupPublishmentSchema.index({ popupId: 1, version: -1 }, { unique: true });

export default mongoose.model<IPopupPublishment>('PopupPublishment', PopupPublishmentSchema);
