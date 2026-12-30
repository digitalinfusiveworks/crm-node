import mongoose, { Schema, Types } from 'mongoose';

interface Reminder {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  invoiceId: Types.ObjectId;
  clientId: Types.ObjectId;
  invoiceNumber: string;
  toEmail: string;
  toName: string;
  createdBy: Types.ObjectId;
  requestHash: string;
  dueDate: Date;
  status: 'pending' | 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled';
  lastError?: string;
  deliveryProvider?: string;
  sentAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<Reminder>({
  workspaceId: { type: Schema.Types.ObjectId, required: true },
  invoiceId: { type: Schema.Types.ObjectId, required: true },
  clientId: { type: Schema.Types.ObjectId, required: true },
  invoiceNumber: { type: String, required: true },
  toEmail: { type: String, required: true },
  toName: { type: String, default: '' },
  createdBy: { type: Schema.Types.ObjectId, required: true },
  requestHash: { type: String, required: true },
  dueDate: { type: Date, required: true },
  status: { type: String, default: 'pending', enum: ['pending', 'queued', 'sending', 'sent', 'failed', 'cancelled'] },
  lastError: String,
  deliveryProvider: String,
  sentAt: Date,
}, { timestamps: true });

schema.index({ workspaceId: 1, createdAt: -1, _id: -1 });
schema.index({ workspaceId: 1, invoiceId: 1, createdAt: -1 });

export default mongoose.model<Reminder>('FinanceReminder', schema);
