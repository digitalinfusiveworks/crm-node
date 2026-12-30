import mongoose, { Schema, Document } from 'mongoose';

/** A topic a training video can belong to ("Getting Started", "CRM" ...). Created by admins, shown in the video form and as filters on /guide. */
export interface IGuideCategory extends Document {
  name: string;
  /** Lower-case copy of the name. Unique, so "CRM" and "crm" can't both exist. */
  nameKey: string;
  createdAt: Date;
  updatedAt: Date;
}

const GuideCategorySchema = new Schema<IGuideCategory>(
  {
    name: { type: String, required: true, trim: true, maxlength: 40 },
    nameKey: { type: String, required: true, unique: true },
  },
  { timestamps: true },
);

export default mongoose.model<IGuideCategory>('GuideCategory', GuideCategorySchema);
