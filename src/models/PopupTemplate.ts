import mongoose, { Document, Schema } from 'mongoose';
import { POPUP_TYPES } from '../config/popupForms';

// popup_templates (handover §23.2). System templates have workspaceId: null
// and isSystemTemplate: true (seeded on boot from config/popupForms.ts,
// matched by `key`). Workspaces can save their own templates.

export interface IPopupTemplate extends Document {
  workspaceId?: mongoose.Types.ObjectId | null;
  key?: string | null;
  name: string;
  description: string;
  type: string;
  accent: string;
  previewImage: string;
  contentConfig: any;
  fields: any[];
  designConfig: any;
  defaultRulesConfig: any; // { displayRules, targeting, frequency, success }
  isSystemTemplate: boolean;
  sortOrder: number;
  status: 'active' | 'archived';
  createdBy?: mongoose.Types.ObjectId | null;
  createdByModel?: 'User' | 'TeamMember' | null;
  createdAt: Date;
  updatedAt: Date;
}

const PopupTemplateSchema = new Schema<IPopupTemplate>(
  {
    workspaceId:        { type: Schema.Types.ObjectId, ref: 'User', default: null },
    key:                { type: String, default: null },
    name:               { type: String, required: true, trim: true, maxlength: 120 },
    description:        { type: String, default: '', maxlength: 500 },
    type:               { type: String, enum: POPUP_TYPES as unknown as string[], default: 'custom' },
    accent:             { type: String, default: '#6d54f4' },
    previewImage:       { type: String, default: '' },
    contentConfig:      { type: Schema.Types.Mixed, default: () => ({ blocks: [] }) },
    fields:             { type: Schema.Types.Mixed, default: () => [] },
    designConfig:       { type: Schema.Types.Mixed, default: () => ({}) },
    defaultRulesConfig: { type: Schema.Types.Mixed, default: () => ({}) },
    isSystemTemplate:   { type: Boolean, default: false },
    sortOrder:          { type: Number, default: 0 },
    status:             { type: String, enum: ['active', 'archived'], default: 'active' },
    createdBy:          { type: Schema.Types.ObjectId, default: null },
    createdByModel:     { type: String, enum: ['User', 'TeamMember', null], default: null },
  },
  { timestamps: true, minimize: false },
);

PopupTemplateSchema.index({ isSystemTemplate: 1, key: 1 });
PopupTemplateSchema.index({ workspaceId: 1, status: 1 });

export default mongoose.model<IPopupTemplate>('PopupTemplate', PopupTemplateSchema);
