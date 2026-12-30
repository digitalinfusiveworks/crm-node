import mongoose, { Schema, Document } from 'mongoose';

export const GUIDE_LEVELS = ['Beginner', 'Intermediate', 'Advanced'] as const;

/** A training video (hosted on YouTube) shown on the public website's /guide page. */
export interface IGuideVideo extends Document {
  title: string;
  description: string;
  youtubeId: string;
  category: string;
  level: (typeof GUIDE_LEVELS)[number];
  duration: string;
  published: boolean;
  featured: boolean;
  order: number;
  createdAt: Date;
  updatedAt: Date;
}

const GuideVideoSchema = new Schema<IGuideVideo>(
  {
    title: { type: String, required: true, trim: true, maxlength: 150 },
    description: { type: String, default: '', trim: true, maxlength: 1000 },
    youtubeId: { type: String, required: true },
    category: { type: String, default: 'Getting Started', trim: true, maxlength: 40 },
    level: { type: String, enum: GUIDE_LEVELS, default: 'Beginner' },
    duration: { type: String, default: '', trim: true, maxlength: 10 },
    published: { type: Boolean, default: false },
    featured: { type: Boolean, default: false },
    order: { type: Number, default: 0 },
  },
  { timestamps: true },
);
GuideVideoSchema.index({ published: 1, featured: -1, order: 1, createdAt: -1 });

export default mongoose.model<IGuideVideo>('GuideVideo', GuideVideoSchema);
