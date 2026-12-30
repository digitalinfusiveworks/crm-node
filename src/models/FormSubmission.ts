import mongoose, { Document, Schema } from 'mongoose';

// models/FormSubmission.ts

export interface IFormSubmission extends Document {
  formId:      mongoose.Types.ObjectId;
  workspaceId: mongoose.Types.ObjectId;

  data: Record<string, string>;

  source?:     string;
  utmSource?:  string;
  utmMedium?:  string;
  utmCampaign?: string;

  // ── NEW: lead-conversion tracking ──
  convertedToLead: boolean;
  leadId?: mongoose.Types.ObjectId | null;
  convertedAt?: Date | null;

  submittedAt: Date;
  isDeleted: boolean;
  deletedAt?: Date | null;
}

const FormSubmissionSchema = new Schema<IFormSubmission>(
  {
    formId:      { type: Schema.Types.ObjectId, ref: 'Form', required: true, index: true },
    workspaceId: { type: Schema.Types.ObjectId, required: true, index: true },

    data: { type: Schema.Types.Mixed, default: {} },

    source:      { type: String, default: '' },
    utmSource:   { type: String, default: '' },
    utmMedium:   { type: String, default: '' },
    utmCampaign: { type: String, default: '' },

    // ── NEW ──
    convertedToLead: { type: Boolean, default: false },
    leadId:           { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    convertedAt:       { type: Date, default: null },

    submittedAt: { type: Date, default: Date.now },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

FormSubmissionSchema.index({ workspaceId: 1, submittedAt: -1 });
FormSubmissionSchema.index({ workspaceId: 1, isDeleted: 1 });
FormSubmissionSchema.index({ workspaceId: 1, convertedToLead: 1 }); // NEW — fast "already converted" filtering

export default mongoose.model<IFormSubmission>('FormSubmission', FormSubmissionSchema);