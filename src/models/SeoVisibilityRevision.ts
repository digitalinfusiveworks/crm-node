import mongoose, { Document, Schema } from 'mongoose';
import type { SeoVisibilityConfigShape } from './SeoVisibility';

/** Immutable copy of every published configuration (and rollbacks), so "restore version N" is always possible. */
export interface ISeoVisibilityRevision extends Document {
  version: number;
  config: SeoVisibilityConfigShape;
  note?: string;
  kind: 'publish' | 'rollback' | 'initial';
  restoredFromVersion?: number;
  actorId?: mongoose.Types.ObjectId;
  actorName?: string;
  createdAt: Date;
}

const SeoVisibilityRevisionSchema = new Schema<ISeoVisibilityRevision>(
  {
    version: { type: Number, required: true, unique: true },
    config: { type: Schema.Types.Mixed, required: true },
    note: { type: String, trim: true, maxlength: 500 },
    kind: { type: String, enum: ['publish', 'rollback', 'initial'], default: 'publish' },
    restoredFromVersion: Number,
    actorId: { type: Schema.Types.ObjectId },
    actorName: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);

export default mongoose.model<ISeoVisibilityRevision>('SeoVisibilityRevision', SeoVisibilityRevisionSchema);
