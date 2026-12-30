import mongoose, { Document, Schema } from 'mongoose';

/**
 * Short-lived, single-use OAuth `state` record (handover §8). Only the SHA-256 of
 * the state is stored, so a database read can't be replayed against the callback.
 * Bound to user + workspace + provider family, expires on its own (TTL).
 */
export interface IMarketingOAuthState extends Document {
  stateHash: string;
  workspaceId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  userModel: 'User' | 'TeamMember';
  family: string;
  /** Encrypted PKCE verifier for families that need it (X, TikTok). */
  codeVerifierCipher?: string | null;
  reconnectConnectionId?: mongoose.Types.ObjectId | null;
  usedAt?: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

const MarketingOAuthStateSchema = new Schema<IMarketingOAuthState>(
  {
    stateHash: { type: String, required: true, unique: true },
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    userModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    family: { type: String, required: true },
    codeVerifierCipher: { type: String, default: null },
    reconnectConnectionId: { type: Schema.Types.ObjectId, default: null },
    usedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
// Safe TTL: this is short-lived security state, never audit or consent data.
MarketingOAuthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<IMarketingOAuthState>('MarketingOAuthState', MarketingOAuthStateSchema);
