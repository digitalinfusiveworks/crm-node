import mongoose, { Document, Schema } from 'mongoose';

/**
 * Reusable message content for workflows and campaigns.
 *  - email:    subject / preheader / body (plain text or HTML, sanitised on save).
 *  - whatsapp: a POINTER to an APPROVED template that lives in Marketing → WhatsApp (Meta approves them, not us),
 *              plus how each {{n}} placeholder is filled from CRM fields. Free-form WhatsApp text is never sent.
 */
export interface IAutomationTemplate extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  nameKey: string;
  channel: 'email' | 'whatsapp';
  category: string;
  language: string;
  subject?: string;
  preheader?: string;
  body?: string;
  bodyFormat: 'text' | 'html';
  waTemplateId?: mongoose.Types.ObjectId | null;
  waConnectionId?: mongoose.Types.ObjectId | null;
  variableMap: Array<{ index: number; component: string; source: 'field' | 'static'; value: string }>;
  /** Set when the template was copied from the built-in starter library (starterTemplates.ts); lets recipes find it again. */
  starterKey?: string | null;
  archived: boolean;
  usageCount: number;
  createdBy?: mongoose.Types.ObjectId | null;
  createdByName?: string | null;
  createdAt: Date;
  updatedAt: Date;
}
const S = new Schema<IAutomationTemplate>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    nameKey: { type: String, required: true },
    channel: { type: String, enum: ['email', 'whatsapp'], required: true },
    category: { type: String, default: 'general', maxlength: 60 },
    language: { type: String, default: 'en', maxlength: 20 },
    subject: { type: String, default: '', maxlength: 250 },
    preheader: { type: String, default: '', maxlength: 200 },
    body: { type: String, default: '', maxlength: 100_000 },
    bodyFormat: { type: String, enum: ['text', 'html'], default: 'text' },
    waTemplateId: { type: Schema.Types.ObjectId, default: null },
    waConnectionId: { type: Schema.Types.ObjectId, default: null },
    variableMap: { type: Schema.Types.Mixed, default: () => [] },
    starterKey: { type: String, default: null },
    archived: { type: Boolean, default: false },
    usageCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    createdByName: { type: String, default: null },
  },
  { timestamps: true },
);
S.index({ workspaceId: 1, channel: 1, archived: 1 });
S.index({ workspaceId: 1, starterKey: 1 });
S.index({ workspaceId: 1, channel: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { archived: false } });
export default mongoose.model<IAutomationTemplate>('AutomationTemplate', S);
