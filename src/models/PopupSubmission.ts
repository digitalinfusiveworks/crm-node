import mongoose, { Document, Schema } from 'mongoose';
import { CRM_STATUSES, CrmStatus } from '../config/popupForms';

// popup_submissions (handover §23.8). name/email/phone/company are
// denormalised at write time from the popup's CRM field mapping, so the
// Submissions table can search/filter in Mongo instead of in app code.
// `fieldsSnapshot` keeps the field labels as they were when the visitor
// submitted, so renaming a field later never orphans old answers.

export interface IPopupSubmission extends Document {
  workspaceId: mongoose.Types.ObjectId;
  popupId: mongoose.Types.ObjectId;
  popupVersion: number;
  campaignId?: mongoose.Types.ObjectId | null;

  data: Record<string, any>;
  fieldsSnapshot: Array<{ id: string; key: string; label: string; type: string; order: number }>;

  name: string;
  email: string;
  phone: string;
  company: string;

  sourceUrl: string;
  landingPage: string;
  referrer: string;
  referrerHost: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm: string;
  utmContent: string;
  device: string;
  browser: string;
  visitorType: 'new' | 'returning' | '';
  sessionId: string;
  visitorId: string;
  clientSubmissionId: string;
  contentHash: string;
  ipHash: string;
  ipAddress: string;
  userAgent: string;

  leadId?: mongoose.Types.ObjectId | null;
  dealId?: mongoose.Types.ObjectId | null;
  crmStatus: CrmStatus;
  crmError: string;
  tags: string[];
  assignedToId?: mongoose.Types.ObjectId | null;
  assignedToModel?: 'User' | 'TeamMember' | null;

  submittedAt: Date;
  isDeleted: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const PopupSubmissionSchema = new Schema<IPopupSubmission>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, ref: 'User', required: true },
    popupId:      { type: Schema.Types.ObjectId, ref: 'PopupForm', required: true },
    popupVersion: { type: Number, default: 0 },
    campaignId:   { type: Schema.Types.ObjectId, ref: 'PopupCampaign', default: null },

    data:           { type: Schema.Types.Mixed, default: {} },
    fieldsSnapshot: { type: Schema.Types.Mixed, default: () => [] },

    name:    { type: String, default: '' },
    email:   { type: String, default: '', lowercase: true },
    phone:   { type: String, default: '' },
    company: { type: String, default: '' },

    sourceUrl:          { type: String, default: '' },
    landingPage:        { type: String, default: '' },
    referrer:           { type: String, default: '' },
    referrerHost:       { type: String, default: '' },
    utmSource:          { type: String, default: '' },
    utmMedium:          { type: String, default: '' },
    utmCampaign:        { type: String, default: '' },
    utmTerm:            { type: String, default: '' },
    utmContent:         { type: String, default: '' },
    device:             { type: String, default: '' },
    browser:            { type: String, default: '' },
    visitorType:        { type: String, enum: ['new', 'returning', ''], default: '' },
    sessionId:          { type: String, default: '' },
    visitorId:          { type: String, default: '' },
    clientSubmissionId: { type: String, default: '' },
    contentHash:        { type: String, default: '' },
    ipHash:             { type: String, default: '' },
    ipAddress:          { type: String, default: '' },
    userAgent:          { type: String, default: '' },

    leadId:          { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    dealId:          { type: Schema.Types.ObjectId, ref: 'Deal', default: null },
    crmStatus:       { type: String, enum: CRM_STATUSES as unknown as string[], default: 'pending' },
    crmError:        { type: String, default: '' },
    tags:            { type: [String], default: [] },
    assignedToId:    { type: Schema.Types.ObjectId, default: null },
    assignedToModel: { type: String, enum: ['User', 'TeamMember', null], default: null },

    submittedAt: { type: Date, default: () => new Date() },
    isDeleted:   { type: Boolean, default: false },
    deletedAt:   { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

PopupSubmissionSchema.index({ workspaceId: 1, isDeleted: 1, submittedAt: -1 });
PopupSubmissionSchema.index({ workspaceId: 1, popupId: 1, submittedAt: -1 });
PopupSubmissionSchema.index({ workspaceId: 1, campaignId: 1, submittedAt: -1 });
PopupSubmissionSchema.index({ workspaceId: 1, email: 1 });
// Duplicate-submission guard #1: the runtime sends one id per popup display,
// so a double-click / retried request can never create two rows.
PopupSubmissionSchema.index(
  { popupId: 1, clientSubmissionId: 1 },
  { unique: true, partialFilterExpression: { clientSubmissionId: { $type: 'string', $gt: '' } } },
);
// Duplicate-submission guard #2: same content to the same popup within the
// dedupe window (checked in the controller).
PopupSubmissionSchema.index({ popupId: 1, contentHash: 1, submittedAt: -1 });

export default mongoose.model<IPopupSubmission>('PopupSubmission', PopupSubmissionSchema);
