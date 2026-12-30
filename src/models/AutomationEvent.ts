import mongoose, { Document, Schema } from 'mongoose';

/** A CRM event the automation module has seen. `eventKey` is unique per workspace, so a repeated event is a no-op. */
export interface IAutomationEvent extends Document {
  workspaceId: mongoose.Types.ObjectId;
  type: string;
  recordType: 'lead' | 'deal';
  recordId: mongoose.Types.ObjectId;
  eventKey: string;
  data: Record<string, any>;
  enrolled: number;
  createdAt: Date;
}
const S = new Schema<IAutomationEvent>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, required: true },
    recordType: { type: String, enum: ['lead', 'deal'], required: true },
    recordId: { type: Schema.Types.ObjectId, required: true },
    eventKey: { type: String, required: true },
    data: { type: Schema.Types.Mixed, default: () => ({}) },
    enrolled: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
S.index({ workspaceId: 1, eventKey: 1 }, { unique: true });
S.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
export default mongoose.model<IAutomationEvent>('AutomationEvent', S);
