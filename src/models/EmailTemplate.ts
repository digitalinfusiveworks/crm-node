import mongoose, { Document, Schema } from 'mongoose';

// A workspace's customised version of one email type's template. Only the
// email types marked `editable` in config/emailNotifications.ts can have one;
// when no row exists for (workspaceId, emailType) the catalog's built-in
// default is used. Deleting the row = "reset to default".
//
// body is plain text with {{variables}} (never raw HTML) — the renderer
// HTML-escapes everything and turns blank lines into paragraphs, so an owner
// can't inject markup/scripts into outgoing mail.
export interface IEmailTemplate extends Document {
  workspaceId: mongoose.Types.ObjectId;
  emailType: string;
  subject: string;
  body: string;
  buttonText: string;
  buttonUrl?: string | null;   // only for email types with allowButtonUrl (submitter confirmations)
  updatedById: mongoose.Types.ObjectId;
  updatedByModel: 'User' | 'TeamMember';
  createdAt: Date;
  updatedAt: Date;
}

const EmailTemplateSchema = new Schema<IEmailTemplate>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    emailType:   { type: String, required: true },
    subject:     { type: String, required: true, trim: true, maxlength: 200 },
    body:        { type: String, required: true, maxlength: 5000 },
    buttonText:  { type: String, default: '', trim: true, maxlength: 40 },
    buttonUrl:   { type: String, default: null, trim: true, maxlength: 500 },
    updatedById:    { type: Schema.Types.ObjectId, required: true, refPath: 'updatedByModel' },
    updatedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

EmailTemplateSchema.index({ workspaceId: 1, emailType: 1 }, { unique: true });

export default mongoose.model<IEmailTemplate>('EmailTemplate', EmailTemplateSchema);
