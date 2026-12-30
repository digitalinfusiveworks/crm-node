import mongoose, { Document, Schema } from 'mongoose';

export interface IModule extends Document {
  key:         string;
  label:       string;
  description: string;
  isActive:    boolean;
}

const ModuleSchema = new Schema<IModule>(
  {
    key:         { type: String, required: true, unique: true, lowercase: true, trim: true },
    label:       { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    isActive:    { type: Boolean, default: true },
  },
  { timestamps: true }
);

export default mongoose.model<IModule>('Module', ModuleSchema);
