import mongoose, { Document, Schema } from 'mongoose';

export type GlossaryRevisionAction = 'created' | 'updated' | 'status_changed' | 'deleted';

export interface IGlossaryRevisionChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface IGlossaryTermRevision extends Document {
  term: mongoose.Types.ObjectId;
  changedBy: mongoose.Types.ObjectId; // SuperAdmin who made the edit
  action: GlossaryRevisionAction;
  changes: IGlossaryRevisionChange[]; // empty for 'created'
  createdAt: Date; // when the change happened — this IS the "time" we record
}

const GlossaryRevisionChangeSchema = new Schema<IGlossaryRevisionChange>(
  {
    field: { type: String, required: true },
    from: { type: Schema.Types.Mixed },
    to: { type: Schema.Types.Mixed },
  },
  { _id: false }
);

const GlossaryTermRevisionSchema = new Schema<IGlossaryTermRevision>(
  {
    term: { type: Schema.Types.ObjectId, ref: 'GlossaryTerm', required: true, index: true },
    changedBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
    action: { type: String, enum: ['created', 'updated', 'status_changed', 'deleted'], default: 'updated' },
    changes: { type: [GlossaryRevisionChangeSchema], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

GlossaryTermRevisionSchema.index({ term: 1, createdAt: -1 });

export default mongoose.model<IGlossaryTermRevision>('GlossaryTermRevision', GlossaryTermRevisionSchema);