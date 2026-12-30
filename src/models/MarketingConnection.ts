import mongoose, { Document, Schema } from 'mongoose';
import { CONNECTION_STATUSES, ConnectionStatus, PROVIDERS, Provider, ProviderCapability } from '../config/marketing';

/**
 * One connected external account: a Facebook Page, an Instagram professional
 * account, a WhatsApp phone number, a LinkedIn organisation … (handover §9).
 *
 * Tokens are stored ONLY as ciphertext (services/marketing/tokenCrypto.ts) and
 * are `select: false`, so no query returns them unless it asks by name — the
 * list endpoints, the capability endpoint and the audit log can never leak one.
 */
export interface IMarketingConnection extends Document {
  workspaceId: mongoose.Types.ObjectId;
  provider: Provider;
  oauthFamily: string;
  providerAccountId: string;
  displayName: string;
  username?: string | null;
  accountType: 'page' | 'professional_account' | 'organization' | 'channel' | 'phone_number' | 'property' | 'sandbox';
  avatarUrl?: string | null;
  scopes: string[];
  /** Capabilities confirmed at connect time (provider ceiling ∩ granted scopes). */
  grantedCapabilities: ProviderCapability[];
  accessTokenCipher?: string | null;
  refreshTokenCipher?: string | null;
  tokenExpiresAt?: Date | null;
  status: ConnectionStatus;
  statusReason?: string | null;
  lastSyncedAt?: Date | null;
  lastErrorAt?: Date | null;
  /** e.g. an Instagram account points at the Facebook Page it was discovered through. */
  parentConnectionId?: mongoose.Types.ObjectId | null;
  /** Provider-specific ids: { pageId, igUserId, wabaId, phoneNumberId, qualityRating, … } — never secrets. */
  metadata: Record<string, any>;
  sandbox: boolean;
  createdBy?: mongoose.Types.ObjectId | null;
  createdByModel?: 'User' | 'TeamMember' | null;
  disconnectedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const MarketingConnectionSchema = new Schema<IMarketingConnection>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    provider: { type: String, enum: PROVIDERS, required: true },
    oauthFamily: { type: String, required: true },
    providerAccountId: { type: String, required: true },
    displayName: { type: String, required: true },
    username: { type: String, default: null },
    accountType: { type: String, enum: ['page', 'professional_account', 'organization', 'channel', 'phone_number', 'property', 'sandbox'], required: true },
    avatarUrl: { type: String, default: null },
    scopes: { type: [String], default: [] },
    grantedCapabilities: { type: [String], default: [] },
    accessTokenCipher: { type: String, select: false, default: null },
    refreshTokenCipher: { type: String, select: false, default: null },
    tokenExpiresAt: { type: Date, default: null },
    status: { type: String, enum: CONNECTION_STATUSES, default: 'connected' },
    statusReason: { type: String, default: null },
    lastSyncedAt: { type: Date, default: null },
    lastErrorAt: { type: Date, default: null },
    parentConnectionId: { type: Schema.Types.ObjectId, ref: 'MarketingConnection', default: null },
    metadata: { type: Schema.Types.Mixed, default: {} },
    sandbox: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    createdByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    disconnectedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// One row per (workspace, provider, external account). Reconnecting revives the row rather than duplicating it.
MarketingConnectionSchema.index({ workspaceId: 1, provider: 1, providerAccountId: 1 }, { unique: true });
MarketingConnectionSchema.index({ workspaceId: 1, status: 1 });
// Webhooks arrive knowing only the provider's ids — this is how an event is mapped back to a workspace.
MarketingConnectionSchema.index({ provider: 1, providerAccountId: 1, status: 1 });
MarketingConnectionSchema.index({ provider: 1, 'metadata.phoneNumberId': 1 }, { sparse: true });
// Token-refresh sweep
MarketingConnectionSchema.index({ status: 1, tokenExpiresAt: 1 });

export default mongoose.model<IMarketingConnection>('MarketingConnection', MarketingConnectionSchema);
