import mongoose, { Document, Schema } from 'mongoose';
import { PROVIDERS, Provider } from '../config/marketing';

/** A social DM / WhatsApp thread (handover §9 `marketing_conversations`). */
export interface IMarketingConversation extends Document {
  workspaceId: mongoose.Types.ObjectId;
  connectionId: mongoose.Types.ObjectId;
  provider: Provider;
  providerConversationId: string;
  participant: { providerUserId: string; name: string; handle?: string | null; avatarUrl?: string | null; phoneKey?: string | null };
  contactId?: mongoose.Types.ObjectId | null;
  leadId?: mongoose.Types.ObjectId | null;
  assignedTo?: mongoose.Types.ObjectId | null;
  assignedToModel?: 'User' | 'TeamMember' | null;
  internalStatus: 'open' | 'pending' | 'resolved';
  labels: string[];
  unreadCount: number;
  lastMessageAt: Date;
  /** Truncated preview for the list only — never the full body. */
  lastMessagePreview: string;
  lastMessageDirection?: 'in' | 'out' | null;
  /** Start of the WhatsApp 24 h service window. Free-form replies are refused outside it. */
  lastInboundAt?: Date | null;
  firstResponseAt?: Date | null;
  notes: Array<{ _id: mongoose.Types.ObjectId; authorId: mongoose.Types.ObjectId; authorModel: 'User' | 'TeamMember'; authorName: string; text: string; createdAt: Date }>;
  createdAt: Date;
  updatedAt: Date;
}
const MarketingConversationSchema = new Schema<IMarketingConversation>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'MarketingConnection', required: true },
    provider: { type: String, enum: PROVIDERS, required: true },
    providerConversationId: { type: String, required: true },
    participant: {
      providerUserId: { type: String, required: true },
      name: { type: String, default: '' },
      handle: { type: String, default: null },
      avatarUrl: { type: String, default: null },
      phoneKey: { type: String, default: null },
    },
    contactId: { type: Schema.Types.ObjectId, default: null },
    leadId: { type: Schema.Types.ObjectId, default: null },
    assignedTo: { type: Schema.Types.ObjectId, default: null },
    assignedToModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    internalStatus: { type: String, enum: ['open', 'pending', 'resolved'], default: 'open' },
    labels: { type: [String], default: [] },
    unreadCount: { type: Number, default: 0 },
    lastMessageAt: { type: Date, default: Date.now },
    lastMessagePreview: { type: String, default: '' },
    lastMessageDirection: { type: String, enum: ['in', 'out', null], default: null },
    lastInboundAt: { type: Date, default: null },
    firstResponseAt: { type: Date, default: null },
    notes: {
      type: [{
        authorId: { type: Schema.Types.ObjectId, required: true },
        authorModel: { type: String, enum: ['User', 'TeamMember'], required: true },
        authorName: { type: String, default: '' },
        text: { type: String, required: true, maxlength: 2000 },
        createdAt: { type: Date, default: Date.now },
      }],
      default: [],
    },
  },
  { timestamps: true },
);
MarketingConversationSchema.index({ workspaceId: 1, connectionId: 1, providerConversationId: 1 }, { unique: true });
MarketingConversationSchema.index({ workspaceId: 1, lastMessageAt: -1 });
MarketingConversationSchema.index({ workspaceId: 1, internalStatus: 1, lastMessageAt: -1 });
MarketingConversationSchema.index({ workspaceId: 1, assignedTo: 1, lastMessageAt: -1 });
export default mongoose.model<IMarketingConversation>('MarketingConversation', MarketingConversationSchema);
