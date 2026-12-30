import mongoose, { Document, Schema } from 'mongoose';
import { POPUP_STATUSES, POPUP_TYPES, PopupStatus, PopupType } from '../config/popupForms';

// popup_forms (handover §23.1). The nested configs — content, fields,
// design, displayRules (§23.6), targeting (§23.7), frequency, success, crm,
// notifications, integrations (§23.12) — are embedded sub-documents: each is
// owned by exactly one popup and always read with it, so separate
// collections would only add joins. Their shape is enforced by the
// normalisers in config/popupForms.ts, which every write path goes through,
// so they're stored as Mixed here rather than duplicated as schema.
//
// `publishedConfig` is the snapshot the public runtime actually serves.
// Editing a live popup changes the draft only — visitors keep seeing the
// published version until someone publishes again (hasUnpublishedChanges).

export interface IPopupStats {
  views: number;
  engagements: number;
  formStarts: number;
  submissions: number;
  closes: number;
}

export interface IPopupForm extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  slug: string;
  description: string;
  type: PopupType;
  status: PopupStatus;
  campaignId?: mongoose.Types.ObjectId | null;
  templateId?: mongoose.Types.ObjectId | null;

  content: any;
  fields: any[];
  design: any;
  displayRules: any;
  targeting: any;
  frequency: any;
  success: any;
  crm: any;
  notifications: any;

  stats: IPopupStats;

  version: number;              // last published version number (0 = never published)
  publishedConfig?: any;        // snapshot served to websites
  publishedAt?: Date | null;
  hasUnpublishedChanges: boolean;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  updatedBy?: mongoose.Types.ObjectId | null;
  updatedByModel?: 'User' | 'TeamMember' | null;

  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const StatsSchema = new Schema<IPopupStats>(
  {
    views:       { type: Number, default: 0 },
    engagements: { type: Number, default: 0 },
    formStarts:  { type: Number, default: 0 },
    submissions: { type: Number, default: 0 },
    closes:      { type: Number, default: 0 },
  },
  { _id: false },
);

const PopupFormSchema = new Schema<IPopupForm>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true, maxlength: 200 },
    slug:        { type: String, required: true, trim: true },
    description: { type: String, default: '', maxlength: 2000 },
    type:        { type: String, enum: POPUP_TYPES as unknown as string[], default: 'custom' },
    status:      { type: String, enum: POPUP_STATUSES as unknown as string[], default: 'draft' },
    campaignId:  { type: Schema.Types.ObjectId, ref: 'PopupCampaign', default: null },
    templateId:  { type: Schema.Types.ObjectId, ref: 'PopupTemplate', default: null },

    content:       { type: Schema.Types.Mixed, default: () => ({ blocks: [] }) },
    fields:        { type: Schema.Types.Mixed, default: () => [] },
    design:        { type: Schema.Types.Mixed, default: () => ({}) },
    displayRules:  { type: Schema.Types.Mixed, default: () => ({}) },
    targeting:     { type: Schema.Types.Mixed, default: () => ({}) },
    frequency:     { type: Schema.Types.Mixed, default: () => ({}) },
    success:       { type: Schema.Types.Mixed, default: () => ({}) },
    crm:           { type: Schema.Types.Mixed, default: () => ({}) },
    notifications: { type: Schema.Types.Mixed, default: () => ({}) },

    stats: { type: StatsSchema, default: () => ({}) },

    version:               { type: Number, default: 0 },
    publishedConfig:       { type: Schema.Types.Mixed, default: null },
    publishedAt:           { type: Date, default: null },
    hasUnpublishedChanges: { type: Boolean, default: false },

    createdBy:      { type: Schema.Types.ObjectId, required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    updatedBy:      { type: Schema.Types.ObjectId, default: null },
    updatedByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

PopupFormSchema.index({ workspaceId: 1, isDeleted: 1, updatedAt: -1 });
PopupFormSchema.index({ workspaceId: 1, status: 1 });
PopupFormSchema.index({ workspaceId: 1, campaignId: 1 });
// Slugs are public (share URL / ?cubigent_popup=) so they're globally unique.
PopupFormSchema.index({ slug: 1 }, { unique: true });

export default mongoose.model<IPopupForm>('PopupForm', PopupFormSchema);
