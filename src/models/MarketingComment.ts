import mongoose, { Document, Schema } from 'mongoose';
import { PROVIDERS, Provider } from '../config/marketing';

export interface IMarketingComment extends Document {
  workspaceId: mongoose.Types.ObjectId;
  connectionId: mongoose.Types.ObjectId;
  provider: Provider;
  providerCommentId: string;
  providerPostId: string;
  postId?: mongoose.Types.ObjectId | null;
  author: { id: string; name: string; handle?: string | null };
  body: string;
  /** What the platform shows. */
  moderationStatus: 'visible' | 'hidden' | 'flagged' | 'deleted';
  /** Our own workflow state, independent of the platform. */
  internalStatus: 'open' | 'replied' | 'resolved' | 'ignored';
  sentiment?: 'positive' | 'neutral' | 'negative' | null;
  tags: string[];
  assignedTo?: mongoose.Types.ObjectId | null;
  assignedToModel?: 'User' | 'TeamMember' | null;
  replies: Array<{ providerReplyId?: string | null; text: string; sentBy: mongoose.Types.ObjectId; sentByModel: 'User' | 'TeamMember'; status: 'sent' | 'failed'; errorCode?: string | null; sentAt: Date }>;
  commentedAt: Date;
  createdAt: Date;
}
const MarketingCommentSchema = new Schema<IMarketingComment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'MarketingConnection', required: true },
    provider: { type: String, enum: PROVIDERS, required: true },
    providerCommentId: { type: String, required: true },
    providerPostId: { type: String, default: '' },
    postId: { type: Schema.Types.ObjectId, default: null },
    author: { id: { type: String, default: '' }, name: { type: String, default: '' }, handle: { type: String, default: null } },
    body: { type: String, default: '', maxlength: 4000 },
    moderationStatus: { type: String, enum: ['visible', 'hidden', 'flagged', 'deleted'], default: 'visible' },
    internalStatus: { type: String, enum: ['open', 'replied', 'resolved', 'ignored'], default: 'open' },
    sentiment: { type: String, enum: ['positive', 'neutral', 'negative', null], default: null },
    tags: { type: [String], default: [] },
    assignedTo: { type: Schema.Types.ObjectId, default: null },
    assignedToModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    replies: {
      type: [{
        providerReplyId: { type: String, default: null },
        text: { type: String, required: true },
        sentBy: { type: Schema.Types.ObjectId, required: true },
        sentByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
        status: { type: String, enum: ['sent', 'failed'], default: 'sent' },
        errorCode: { type: String, default: null },
        sentAt: { type: Date, default: Date.now },
      }],
      default: [],
    },
    commentedAt: { type: Date, default: Date.now },
  },
  { timestamps: { createdAt: true, updatedAt: true } },
);
MarketingCommentSchema.index({ workspaceId: 1, connectionId: 1, providerCommentId: 1 }, { unique: true });
MarketingCommentSchema.index({ workspaceId: 1, commentedAt: -1 });
MarketingCommentSchema.index({ workspaceId: 1, internalStatus: 1, commentedAt: -1 });
export default mongoose.model<IMarketingComment>('MarketingComment', MarketingCommentSchema);
