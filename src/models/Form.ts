import mongoose, { Document, Schema } from 'mongoose';

export type FieldType =
  | 'text' | 'email' | 'phone' | 'textarea' | 'dropdown'
  | 'checkbox' | 'radio' | 'date' | 'file' | 'number';

export interface IFormField {
  id:           string;              // client-generated, e.g. "f_1a2b3c" — stable across edits
  type:         FieldType;
  label:        string;
  placeholder?: string;
  required:     boolean;
  options?:     string[];            // dropdown / radio / checkbox
  allowedCountries?: string[];       // "phone" fields only — ISO codes visitors may pick; empty/undefined = all
  order:        number;
}export interface IFormDesign {
  primaryColor:     string;
  submitButtonText: string;
  successMessage:   string;
  onSubmitAction:   'message' | 'redirect';
  redirectUrl:      string;
}

export interface IFormStats {
  views:       number;
  submissions: number;
}

export interface IForm extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name:        string;   // internal label — shown in dashboard cards & submissions list, never to visitors
  title?:      string;   // public-facing heading — shown on the embed/public form page. Falls back to `name` when empty.
  description?: string;  // public-facing subtitle — shown under the title on the public form page
  status:      'draft' | 'published';

  fields:      IFormField[];
  design:      IFormDesign;
  stats:       IFormStats;

  creatorId:    mongoose.Types.ObjectId;
  creatorModel: 'User' | 'TeamMember';

  isDeleted: boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const FormFieldSchema = new Schema<IFormField>(
  {
    id:          { type: String, required: true },
    type: {
      type: String,
      required: true,
      enum: ['text', 'email', 'phone', 'textarea', 'dropdown', 'checkbox', 'radio', 'date', 'file', 'number'],
    },
    label:       { type: String, required: true, trim: true },
    placeholder: { type: String, default: '' },
    required:    { type: Boolean, default: false },
    options:     { type: [String], default: undefined },
    allowedCountries: { type: [String], default: undefined },
    order:       { type: Number, default: 0 },
  },
  { _id: false }
);

const FormSchema = new Schema<IForm>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true, index: true },

    name:        { type: String, required: true, trim: true, default: 'Untitled form' },
    title:       { type: String, default: '', trim: true },
    description: { type: String, default: '' },
    status:      { type: String, enum: ['draft', 'published'], default: 'draft' },

    fields:      { type: [FormFieldSchema], default: [] },
    design: {
  type: {
    primaryColor:     { type: String, default: '#6d54f4' },
    submitButtonText: { type: String, default: 'Submit' },
    successMessage:   { type: String, default: 'Thanks! We received your submission.' },
    onSubmitAction:   { type: String, enum: ['message', 'redirect'], default: 'message' },
    redirectUrl:      { type: String, default: '' },
  },
  default: () => ({}),
},
    stats: {
      type: {
        views:       { type: Number, default: 0 },
        submissions: { type: Number, default: 0 },
      },
      default: () => ({}),
    },

    creatorId:    { type: Schema.Types.ObjectId, required: true },
    creatorModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

FormSchema.index({ workspaceId: 1, status: 1 });
FormSchema.index({ workspaceId: 1, isDeleted: 1 });

export default mongoose.model<IForm>('Form', FormSchema);