import mongoose, { Document, Schema } from 'mongoose';

export interface ILocation extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name:        string; // e.g. "Noida", "Bengaluru HQ", "Remote"
  description: string;
  /** Where this branch is, for attendance geo-fencing. Set from Attendance settings. */
  geo?: { latitude: number; longitude: number; address?: string; radiusMeters?: number } | null;

  isDeleted:  boolean;
  deletedAt?: Date | null;
}

const LocationSchema = new Schema<ILocation>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    geo: {
      type: new Schema({ latitude: Number, longitude: Number, address: String, radiusMeters: Number }, { _id: false }),
      default: null,
    },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

LocationSchema.index(
  { workspaceId: 1, name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 }, partialFilterExpression: { isDeleted: false } }
);

export default mongoose.model<ILocation>('Location', LocationSchema);
