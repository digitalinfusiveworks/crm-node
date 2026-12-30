import mongoose, { Document, Schema } from 'mongoose';
import { EVENT_TYPES, PopupEventType } from '../config/popupForms';

// popup_analytics_events (§23.10) + popup_submission_events (§23.9) in one
// log. A submission's lifecycle (viewed → engaged → form_started → submitted)
// is the same stream of events keyed by the same visitor/session, so one
// collection answers both "what happened to this submission?"
// (submissionId / sessionId) and "how is this popup converting?" (group-by).
//
// dateKey ('YYYY-MM-DD', IST) and referrerHost are computed once at write
// time so every analytics breakdown is a plain $group — no date math in the
// pipeline. Events expire after ~13 months (TTL) to bound storage.

export interface IPopupEvent extends Document {
  workspaceId: mongoose.Types.ObjectId;
  popupId: mongoose.Types.ObjectId;
  campaignId?: mongoose.Types.ObjectId | null;
  submissionId?: mongoose.Types.ObjectId | null;
  popupVersion: number;
  eventType: PopupEventType;
  visitorId: string;
  sessionId: string;
  visitorType: 'new' | 'returning' | '';
  pageUrl: string;
  pagePath: string;
  referrer: string;
  referrerHost: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  device: string;
  browser: string;
  metadata: Record<string, any>;
  dateKey: string;
  eventAt: Date;
}

const PopupEventSchema = new Schema<IPopupEvent>(
  {
    workspaceId:  { type: Schema.Types.ObjectId, required: true },
    popupId:      { type: Schema.Types.ObjectId, ref: 'PopupForm', required: true },
    campaignId:   { type: Schema.Types.ObjectId, default: null },
    submissionId: { type: Schema.Types.ObjectId, default: null },
    popupVersion: { type: Number, default: 0 },
    eventType:    { type: String, enum: EVENT_TYPES as unknown as string[], required: true },
    visitorId:    { type: String, default: '' },
    sessionId:    { type: String, default: '' },
    visitorType:  { type: String, enum: ['new', 'returning', ''], default: '' },
    pageUrl:      { type: String, default: '' },
    pagePath:     { type: String, default: '' },
    referrer:     { type: String, default: '' },
    referrerHost: { type: String, default: '' },
    utmSource:    { type: String, default: '' },
    utmMedium:    { type: String, default: '' },
    utmCampaign:  { type: String, default: '' },
    device:       { type: String, default: '' },
    browser:      { type: String, default: '' },
    metadata:     { type: Schema.Types.Mixed, default: {} },
    dateKey:      { type: String, required: true },
    eventAt:      { type: Date, default: () => new Date() },
  },
  { versionKey: false },
);

PopupEventSchema.index({ workspaceId: 1, dateKey: 1, eventType: 1 });
PopupEventSchema.index({ workspaceId: 1, popupId: 1, dateKey: 1 });
PopupEventSchema.index({ workspaceId: 1, campaignId: 1, dateKey: 1 });
PopupEventSchema.index({ popupId: 1, sessionId: 1, eventType: 1 });
PopupEventSchema.index({ eventAt: 1 }, { expireAfterSeconds: 400 * 24 * 3600 });

export default mongoose.model<IPopupEvent>('PopupEvent', PopupEventSchema);
