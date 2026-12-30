import mongoose, { Document, Schema } from 'mongoose';
import { CAMPAIGN_STATUSES, CampaignStatus } from '../config/popupForms';

// popup_campaigns (handover §23.3). Membership (§23.4 popup_campaign_items)
// is PopupForm.campaignId: a popup belongs to at most one campaign, which is
// what the builder's single "Campaign" field and every submission's
// campaignId assume — a many-to-many join would make "which campaign did
// this submission convert for?" ambiguous.
//
// Only `active` campaigns (inside their start/end window) let their popups
// reach websites; jobs/popupCampaigns.ts flips scheduled → active →
// completed as the dates pass.

export interface IPopupCampaign extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  description: string;
  status: CampaignStatus;
  startAt?: Date | null;
  endAt?: Date | null;
  color: string;
  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  updatedBy?: mongoose.Types.ObjectId | null;
  updatedByModel?: 'User' | 'TeamMember' | null;
  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const PopupCampaignSchema = new Schema<IPopupCampaign>(
  {
    workspaceId:    { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:           { type: String, required: true, trim: true, maxlength: 150 },
    description:    { type: String, default: '', maxlength: 2000 },
    status:         { type: String, enum: CAMPAIGN_STATUSES as unknown as string[], default: 'draft' },
    startAt:        { type: Date, default: null },
    endAt:          { type: Date, default: null },
    color:          { type: String, default: '#6d54f4' },
    createdBy:      { type: Schema.Types.ObjectId, required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    updatedBy:      { type: Schema.Types.ObjectId, default: null },
    updatedByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    isDeleted:      { type: Boolean, default: false },
    deletedAt:      { type: Date, default: null },
  },
  { timestamps: true },
);

PopupCampaignSchema.index({ workspaceId: 1, isDeleted: 1, status: 1 });

export default mongoose.model<IPopupCampaign>('PopupCampaign', PopupCampaignSchema);
