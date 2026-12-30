import mongoose, { Document, Schema } from 'mongoose';

export interface IDesignation extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name:        string; // e.g. "Software Engineer", "HR Executive"
  description: string;

  isDeleted:  boolean;
  deletedAt?: Date | null;
}

const DesignationSchema = new Schema<IDesignation>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

DesignationSchema.index(
  { workspaceId: 1, name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 }, partialFilterExpression: { isDeleted: false } }
);

export default mongoose.model<IDesignation>('Designation', DesignationSchema);
