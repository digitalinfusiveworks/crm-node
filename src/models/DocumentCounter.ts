import mongoose, { Document, Schema } from 'mongoose';

/**
 * Gap-free sequence per numbering series per financial year, e.g.
 * { series: 'INV', fy: '2026-27', seq: 123 } → "KF/26-27/000123".
 * Incremented with a single atomic $inc, so two invoices issued at the same
 * moment can never share or skip a number (GST rule: unique, consecutive).
 */
export interface IDocumentCounter extends Document {
  series: string;
  fy: string;
  seq: number;
}

const DocumentCounterSchema = new Schema<IDocumentCounter>({
  series: { type: String, required: true },
  fy:     { type: String, required: true },
  seq:    { type: Number, default: 0 },
});

DocumentCounterSchema.index({ series: 1, fy: 1 }, { unique: true });

export default mongoose.model<IDocumentCounter>('DocumentCounter', DocumentCounterSchema);
