import mongoose, { Document, Schema } from 'mongoose';

export interface IMarketingImport extends Document {
  workspaceId: mongoose.Types.ObjectId;
  filename: string;
  status: 'processing' | 'completed' | 'failed';
  sourceTag: string;
  mapping: Record<string, string>;
  counts: { rows: number; valid: number; duplicate: number; invalid: number; created: number; updated: number; consentRecorded: number };
  rowErrors: Array<{ row: number; code: string; message: string }>;
  createdBy: mongoose.Types.ObjectId;
  completedAt?: Date | null;
  createdAt: Date;
}
const MarketingImportSchema = new Schema<IMarketingImport>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    filename: { type: String, default: 'import.csv' },
    status: { type: String, enum: ['processing', 'completed', 'failed'], default: 'processing' },
    sourceTag: { type: String, default: 'import' },
    mapping: { type: Schema.Types.Mixed, default: {} },
    counts: {
      rows: { type: Number, default: 0 }, valid: { type: Number, default: 0 }, duplicate: { type: Number, default: 0 },
      invalid: { type: Number, default: 0 }, created: { type: Number, default: 0 }, updated: { type: Number, default: 0 },
      consentRecorded: { type: Number, default: 0 },
    },
    rowErrors: { type: [{ row: Number, code: String, message: String, _id: false }], default: [] },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    completedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
MarketingImportSchema.index({ workspaceId: 1, createdAt: -1 });
export default mongoose.model<IMarketingImport>('MarketingImport', MarketingImportSchema);
