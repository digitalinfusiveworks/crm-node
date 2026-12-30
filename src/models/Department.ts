import mongoose, { Document, Schema } from 'mongoose';

export interface IDepartment extends Document {
  workspaceId: mongoose.Types.ObjectId; // the workspace owner (User) this belongs to
  name:        string;
  description: string;

  isDeleted:  boolean;
  deletedAt?: Date | null;
}

const DepartmentSchema = new Schema<IDepartment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// One department name per workspace (case-insensitive) — partial so a
// deleted department's name frees up for reuse. Mirrors Role's index.
DepartmentSchema.index(
  { workspaceId: 1, name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 }, partialFilterExpression: { isDeleted: false } }
);

export default mongoose.model<IDepartment>('Department', DepartmentSchema);
