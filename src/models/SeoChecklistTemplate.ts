import mongoose, { Document, Schema } from 'mongoose';
import { PAGE_TYPES, CATEGORIES } from '../services/seo/constants';

/** A versioned checklist. The version bumps whenever a rule in it changes, and every audit run records the version it used. */
export interface ISeoChecklistTemplate extends Document {
  name: string;
  description?: string;
  version: number;
  /** Version of the built-in rule catalogue this template was last synced with. */
  catalogVersion: number;
  isActive: boolean;
  isDefault: boolean;
  pageTypes: string[]; // empty = every page type
  categories: string[];
  createdBy?: mongoose.Types.ObjectId;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const SeoChecklistTemplateSchema = new Schema<ISeoChecklistTemplate>(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000 },
    version: { type: Number, default: 1 },
    catalogVersion: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true, index: true },
    isDefault: { type: Boolean, default: false },
    pageTypes: { type: [{ type: String, enum: PAGE_TYPES }], default: [] },
    categories: { type: [{ type: String, enum: CATEGORIES }], default: [...CATEGORIES] },
    createdBy: { type: Schema.Types.ObjectId },
    updatedBy: { type: Schema.Types.ObjectId },
  },
  { timestamps: true }
);
SeoChecklistTemplateSchema.index({ isDefault: 1 }, { unique: true, partialFilterExpression: { isDefault: true } });

export default mongoose.model<ISeoChecklistTemplate>('SeoChecklistTemplate', SeoChecklistTemplateSchema);
