import { ContentType, OAuthFamily, Provider, ProviderCapability } from '../../../config/marketing';
import { ProviderFailureInput } from '../retryRules';
import { RawInsight } from '../metrics';

/**
 * The provider boundary (handover §5). Everything platform-specific lives behind
 * these interfaces, so a Meta API change cannot reach the controllers, workers or UI.
 * An adapter exposes ONLY what it can really do — the registry derives capabilities
 * from it, never the other way round.
 */
export interface ConnectionView {
  id: string;
  workspaceId: string;
  provider: Provider;
  providerAccountId: string;
  displayName: string;
  scopes: string[];
  metadata: Record<string, any>;
}
export interface AdapterContext { connection: ConnectionView; accessToken: string }

export interface PublishMedia { url: string; kind: 'image' | 'video'; mimeType: string; altText?: string }
export interface PublishInput {
  contentType: ContentType;
  /** Caption with hashtags and UTM already applied. */
  caption: string;
  media: PublishMedia[];
  options: Record<string, any>;
  idempotencyKey: string;
  /** Present when an earlier attempt already created a provider-side container (e.g. an Instagram creation_id). */
  resumeRef?: string | null;
  /** Called the moment the provider returns something we would need to reconcile after a crash. */
  onRequestRef?: (ref: string) => Promise<void>;
}
export interface PublishResult { providerPostId: string; providerPostUrl?: string | null }

export type PublishStatusCheck = { state: 'published'; providerPostId: string; providerPostUrl?: string | null } | { state: 'pending' } | { state: 'not_published' } | { state: 'unknown' };

export interface DiscoveredAccount {
  provider: Provider;
  providerAccountId: string;
  displayName: string;
  username?: string | null;
  avatarUrl?: string | null;
  accountType: 'page' | 'professional_account' | 'organization' | 'channel' | 'phone_number' | 'property';
  accessToken: string;
  refreshToken?: string | null;
  tokenExpiresAt?: Date | null;
  scopes: string[];
  /** Index (within the same discovery result) of the account this one hangs off, e.g. Instagram → its Page. */
  parentIndex?: number;
  metadata: Record<string, any>;
}
export interface TokenSet { accessToken: string; refreshToken?: string | null; expiresAt?: Date | null; scopes: string[] }

export interface OAuthAdapter {
  family: OAuthFamily;
  /** The provider requires PKCE (X, TikTok): start generates a code verifier, keeps it encrypted with the state, and sends the challenge. */
  usesPkce?: boolean;
  /** Scopes requested — kept minimal and listed in one place so app review matches reality. */
  scopes: string[];
  buildAuthUrl(p: { state: string; redirectUri: string; codeChallenge?: string }): string;
  exchangeCode(p: { code: string; redirectUri: string; codeVerifier?: string }): Promise<TokenSet>;
  discoverAccounts(tokens: TokenSet): Promise<DiscoveredAccount[]>;
  /** Best-effort: subscribe the account to webhooks. Failure is recorded, not fatal. */
  subscribeWebhooks?(account: DiscoveredAccount, tokens: TokenSet): Promise<boolean>;
  revoke?(accessToken: string): Promise<void>;
  /** Extend a token that is about to expire without sending the person through the consent screen again. */
  refreshToken?(accessToken: string, refreshToken?: string | null): Promise<{ accessToken: string; refreshToken?: string | null; expiresAt?: Date | null }>;
}

export interface SocialProviderAdapter {
  provider: Provider;
  /** Capabilities this adapter has code for (before scopes / flags / health narrow them). */
  implemented: ProviderCapability[];
  /** Map a granted scope list to the capabilities those scopes permit. */
  capabilitiesForScopes(scopes: string[]): ProviderCapability[];
  publish?(ctx: AdapterContext, input: PublishInput): Promise<PublishResult>;
  checkPublishStatus?(ctx: AdapterContext, requestRef: string | null): Promise<PublishStatusCheck>;
  replyToComment?(ctx: AdapterContext, p: { commentId: string; text: string }): Promise<{ providerReplyId: string | null }>;
  hideComment?(ctx: AdapterContext, p: { commentId: string; hidden: boolean }): Promise<void>;
  sendMessage?(ctx: AdapterContext, p: { recipientId: string; text: string }): Promise<{ providerMessageId: string | null }>;
  syncInsights?(ctx: AdapterContext, range: { from: Date; to: Date }): Promise<{ rows: RawInsight[]; unavailable: string[]; apiVersion: string }>;
}

export interface WhatsAppAdapter {
  syncTemplates(ctx: AdapterContext): Promise<Array<{ providerTemplateId: string; name: string; language: string; category: string; status: string; components: any[]; qualityScore?: string | null; rejectedReason?: string | null }>>;
  sendTemplate(ctx: AdapterContext, p: { to: string; name: string; language: string; bodyParams: string[]; headerParams?: string[] }): Promise<{ providerMessageId: string }>;
  sendText(ctx: AdapterContext, p: { to: string; text: string }): Promise<{ providerMessageId: string }>;
}

/** A provider-side operation that is still running (e.g. a video being processed). Not a failure: retry later with the same ref. */
export class ProviderPendingError extends Error {
  constructor(public requestRef: string, public retryInSeconds = 30) { super('Provider is still processing'); this.name = 'ProviderPendingError'; }
}

/** An HTTP/provider failure carrying everything retryRules needs to classify it. */
export class ProviderHttpError extends Error {
  constructor(public failure: ProviderFailureInput, message = 'Provider request failed') { super(message); this.name = 'ProviderHttpError'; }
}

export interface PendingProviderInfo { provider: Provider; summary: string; prerequisites: string[]; docs: string }
