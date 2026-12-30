import mongoose, { Document, Schema } from 'mongoose';

export const MESSAGE_STATES = ['queued', 'sent', 'delivered', 'read', 'failed', 'received'] as const;
export type MessageState = typeof MESSAGE_STATES[number];

export interface IMarketingMessage extends Document {
  workspaceId: mongoose.Types.ObjectId;
  conversationId: mongoose.Types.ObjectId;
  connectionId: mongoose.Types.ObjectId;
  providerMessageId?: string | null;
  direction: 'in' | 'out';
  type: 'text' | 'image' | 'video' | 'audio' | 'document' | 'template' | 'other';
  text: string;
  templateName?: string | null;
  status: MessageState;
  errorCode?: string | null;
  sentBy?: mongoose.Types.ObjectId | null;
  sentByModel?: 'User' | 'TeamMember' | null;
  /** True if an AI-suggested draft was the starting point (a human still pressed send). */
  aiAssisted: boolean;
  /** A failed send that is SAFE to repeat (the platform never accepted it). An uncertain failure is never retryable. */
  retryable: boolean;
  sentAt?: Date | null;
  deliveredAt?: Date | null;
  readAt?: Date | null;
  receivedAt?: Date | null;
  createdAt: Date;
}
const MarketingMessageSchema = new Schema<IMarketingMessage>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    conversationId: { type: Schema.Types.ObjectId, ref: 'MarketingConversation', required: true },
    connectionId: { type: Schema.Types.ObjectId, required: true },
    providerMessageId: { type: String, default: undefined },
    direction: { type: String, enum: ['in', 'out'], required: true },
    type: { type: String, enum: ['text', 'image', 'video', 'audio', 'document', 'template', 'other'], default: 'text' },
    text: { type: String, default: '', maxlength: 8000 },
    templateName: { type: String, default: null },
    status: { type: String, enum: MESSAGE_STATES, default: 'received' },
    errorCode: { type: String, default: null },
    sentBy: { type: Schema.Types.ObjectId, default: null },
    sentByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    aiAssisted: { type: Boolean, default: false },
    retryable: { type: Boolean, default: false },
    sentAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
MarketingMessageSchema.index({ conversationId: 1, createdAt: -1 });
// A provider message id is unique per connection — the inbound webhook can be delivered twice without duplicating the message.
MarketingMessageSchema.index(
  { workspaceId: 1, connectionId: 1, providerMessageId: 1 },
  { unique: true, partialFilterExpression: { providerMessageId: { $type: 'string' } } },
);
export default mongoose.model<IMarketingMessage>('MarketingMessage', MarketingMessageSchema);
