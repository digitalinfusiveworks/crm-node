/**
 * Marketing module — constants and the provider capability matrix.
 *
 * Everything the module needs to agree on lives here so the controllers, the
 * workers and the tests share one vocabulary. Nothing in this file talks to
 * the network or the database.
 *
 * TENANCY: this codebase's tenant key is `workspaceId` (the owner's User id),
 * resolved from the JWT by middleware/auth.ts — never from the request body.
 * The handover calls it `tenantId`; it is the same concept.
 */

// ── Permission modules (seeded into config/modules.ts) ──────────────────────
// Split like Recruitment / Performance: the sensitive actions get their own key
// so a role can run content without being able to message customers, connect
// accounts or approve posts.
export const MARKETING_MODULE_SEEDS = [
  { key: 'marketing', label: 'Marketing', description: 'Content calendar, posts, campaigns, audiences and analytics' },
  { key: 'marketingInbox', label: 'Marketing Inbox & Comments', description: 'Read and reply to social conversations and comments' },
  { key: 'marketingWhatsapp', label: 'WhatsApp Marketing', description: 'WhatsApp templates, test sends and campaigns (messages real customers)' },
  { key: 'marketingAutomation', label: 'Marketing Automation', description: 'Create, publish and pause automation workflows' },
  { key: 'marketingAi', label: 'Marketing AI Studio', description: 'Generate captions, ideas and reply suggestions' },
  { key: 'marketingApprovals', label: 'Marketing Approvals', description: 'Approve or reject posts waiting for approval (update = approve)' },
  { key: 'marketingSettings', label: 'Marketing Settings & Integrations', description: 'Connect or disconnect accounts, safeguards, audit history' },
] as const;
export type MarketingPermissionModule = typeof MARKETING_MODULE_SEEDS[number]['key'];

// ── Providers ───────────────────────────────────────────────────────────────
/** An account-level provider: one connection row = one Page / IG account / phone number / … */
export const PROVIDERS = [
  'facebook', 'instagram', 'whatsapp', 'linkedin', 'tiktok', 'youtube', 'x', 'google_analytics', 'sandbox',
] as const;
export type Provider = typeof PROVIDERS[number];

/**
 * An OAuth family: one authorization that can yield several connections
 * (Meta → Facebook Pages + the Instagram accounts linked to them).
 * `/connections/:family/oauth/start` takes one of these.
 */
export const OAUTH_FAMILIES = ['meta', 'whatsapp', 'linkedin', 'tiktok', 'youtube', 'x', 'google_analytics'] as const;
export type OAuthFamily = typeof OAUTH_FAMILIES[number];

export const isProvider = (v: unknown): v is Provider => typeof v === 'string' && (PROVIDERS as readonly string[]).includes(v);
export const isOAuthFamily = (v: unknown): v is OAuthFamily => typeof v === 'string' && (OAUTH_FAMILIES as readonly string[]).includes(v);

// ── Capabilities ────────────────────────────────────────────────────────────
export const CAPABILITIES = [
  'publish_text', 'publish_image', 'publish_video', 'publish_carousel',
  'read_comments', 'reply_to_comment', 'moderate_comments',
  'read_conversations', 'send_reply',
  'read_templates', 'send_template',
  'read_insights',
] as const;
export type ProviderCapability = typeof CAPABILITIES[number];

/** The most a provider could ever do. Granted scopes, feature flags and connection health only subtract from this. */
export const PROVIDER_CEILING: Record<Provider, ProviderCapability[]> = {
  facebook: ['publish_text', 'publish_image', 'publish_video', 'read_comments', 'reply_to_comment', 'moderate_comments', 'read_conversations', 'send_reply', 'read_insights'],
  instagram: ['publish_image', 'publish_video', 'publish_carousel', 'read_comments', 'reply_to_comment', 'moderate_comments', 'read_conversations', 'send_reply', 'read_insights'],
  whatsapp: ['read_conversations', 'send_reply', 'read_templates', 'send_template'],
  // Not built yet: each needs provider approval / access we can't verify. Empty on purpose — a capability
  // is only listed when real, tested code backs it. See services/marketing/providers/pending.ts.
  // Built to each provider's documented API but NOT verified against the live service, and off by default (see providerEnabled).
  // A capability is listed only where code for it exists; each is further narrowed by the scopes actually granted.
  linkedin: ['publish_text'],
  x: ['publish_text'],
  tiktok: ['publish_video'],
  youtube: ['publish_video'],
  google_analytics: ['read_insights'],
  sandbox: ['publish_text', 'publish_image', 'publish_video', 'publish_carousel', 'read_comments', 'reply_to_comment', 'moderate_comments', 'read_conversations', 'send_reply', 'read_templates', 'send_template', 'read_insights'],
};

export const PROVIDER_LABEL: Record<Provider, string> = {
  facebook: 'Facebook Pages', instagram: 'Instagram', whatsapp: 'WhatsApp Business', linkedin: 'LinkedIn',
  tiktok: 'TikTok', youtube: 'YouTube', x: 'X', google_analytics: 'Google Analytics', sandbox: 'Sandbox',
};

// ── Statuses ────────────────────────────────────────────────────────────────
export const POST_STATUSES = ['draft', 'pending_approval', 'approved', 'scheduled', 'publishing', 'published', 'partially_published', 'failed', 'cancelled'] as const;
export type PostStatus = typeof POST_STATUSES[number];
export const TARGET_STATUSES = ['pending', 'scheduled', 'publishing', 'published', 'failed', 'cancelled'] as const;
export type TargetStatus = typeof TARGET_STATUSES[number];
export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'dead', 'cancelled', 'uncertain'] as const;
export type JobStatus = typeof JOB_STATUSES[number];
export const CONNECTION_STATUSES = ['connected', 'needs_reauth', 'limited', 'disconnected', 'error'] as const;
export type ConnectionStatus = typeof CONNECTION_STATUSES[number];
export const CONTENT_TYPES = ['text', 'image', 'carousel', 'video', 'reel'] as const;
export type ContentType = typeof CONTENT_TYPES[number];

// ── Error codes (handover §14, plus the ones the build needed) ──────────────
export const ERROR_CODES = [
  'VALIDATION_ERROR', 'FORBIDDEN', 'UNAUTHENTICATED', 'RESOURCE_NOT_FOUND',
  'CONNECTION_REAUTH_REQUIRED', 'PROVIDER_PERMISSION_MISSING', 'PROVIDER_RATE_LIMITED',
  'PROVIDER_UNAVAILABLE', 'PROVIDER_NOT_ENABLED', 'PROVIDER_REJECTED', 'UNSUPPORTED_CAPABILITY',
  'MEDIA_VALIDATION_FAILED', 'APPROVAL_REQUIRED', 'POST_ALREADY_PUBLISHED', 'ACTION_ALREADY_QUEUED',
  'CONSENT_REQUIRED', 'RECIPIENT_OPTED_OUT', 'QUOTA_EXCEEDED', 'INSUFFICIENT_CREDITS', 'VERSION_CONFLICT', 'INVALID_STATE',
  'MESSAGING_WINDOW_CLOSED', 'TEMPLATE_NOT_APPROVED', 'MARKETING_PAUSED', 'AI_DISABLED',
  'AI_UNAVAILABLE', 'IDEMPOTENCY_KEY_REUSED', 'OAUTH_STATE_INVALID', 'WEBHOOK_SIGNATURE_INVALID',
  'RATE_LIMITED', 'INTERNAL_ERROR',
] as const;
export type MarketingErrorCode = typeof ERROR_CODES[number];

// ── Limits ──────────────────────────────────────────────────────────────────
export const LIMITS = {
  /** A post may not be scheduled closer than this to now (the worker tick is 15 s; this leaves room to cancel). */
  MIN_SCHEDULE_LEAD_MS: 60_000,
  /** …nor further out than this. */
  MAX_SCHEDULE_HORIZON_DAYS: 365,
  MAX_TARGETS_PER_POST: 12,
  MAX_MEDIA_PER_TARGET: 10,
  MAX_PUBLISH_ATTEMPTS: 5,
  JOB_LEASE_MS: 5 * 60_000,
  MAX_HISTORY_ENTRIES: 100,
  IMPORT_MAX_ROWS: 5000,
  SEGMENT_STATIC_MAX: 5000,
  PAGE_DEFAULT: 25,
  PAGE_MAX: 100,
  OAUTH_STATE_TTL_MS: 10 * 60_000,
  IDEMPOTENCY_TTL_SECONDS: 24 * 3600,
  AI_PROMPT_MAX_CHARS: 4000,
  /** WhatsApp customer-service window: free-form replies only within 24 h of the customer's last message. */
  WA_SESSION_WINDOW_MS: 24 * 3600 * 1000,
  WA_SEND_BATCH: 50,
} as const;

// ── Provider feature flags ──────────────────────────────────────────────────
/**
 * Whether a provider may be used at all in this deployment. Evaluated from the
 * environment on every call so a provider can be switched off WITHOUT a deploy
 * only if the process restarts with the new env — per-workspace and global
 * pauses live in MarketingSettings and apply instantly.
 *
 *   facebook / instagram / whatsapp  → on when META_APP_ID + META_APP_SECRET are set
 *   linkedin / x / tiktok / youtube / google_analytics → OFF until MARKETING_PROVIDER_<NAME>=true
 *   sandbox                          → on outside production (or MARKETING_SANDBOX_ENABLED=true)
 */
export function providerEnabled(provider: Provider, env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env[`MARKETING_PROVIDER_${provider.toUpperCase()}`];
  if (flag === 'false') return false;
  switch (provider) {
    case 'facebook': case 'instagram': case 'whatsapp':
      return flag === 'true' || (!!env.META_APP_ID && !!env.META_APP_SECRET);
    case 'sandbox':
      return env.MARKETING_SANDBOX_ENABLED === 'true' || (env.NODE_ENV !== 'production' && env.MARKETING_SANDBOX_ENABLED !== 'false');
    default:
      // Needs BOTH the explicit switch (these integrations need provider approval first) AND the app credentials.
      return flag === 'true' && providerCredentialsPresent(provider, env);
  }
}

export function providerCredentialsPresent(provider: Provider, env: NodeJS.ProcessEnv = process.env): boolean {
  switch (provider) {
    case 'linkedin': return !!env.LINKEDIN_CLIENT_ID && !!env.LINKEDIN_CLIENT_SECRET;
    case 'x': return !!env.X_CLIENT_ID && !!env.X_CLIENT_SECRET;
    case 'tiktok': return !!env.TIKTOK_CLIENT_KEY && !!env.TIKTOK_CLIENT_SECRET;
    case 'youtube': case 'google_analytics': return !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET;
    default: return true;
  }
}

export const OAUTH_FAMILY_PROVIDERS: Record<OAuthFamily, Provider[]> = {
  meta: ['facebook', 'instagram'],
  whatsapp: ['whatsapp'],
  linkedin: ['linkedin'],
  tiktok: ['tiktok'],
  youtube: ['youtube'],
  x: ['x'],
  google_analytics: ['google_analytics'],
};

export function familyEnabled(family: OAuthFamily, env: NodeJS.ProcessEnv = process.env): boolean {
  return OAUTH_FAMILY_PROVIDERS[family].some((p) => providerEnabled(p, env));
}

// ── Defaults ────────────────────────────────────────────────────────────────
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
export const DEFAULT_SETTINGS = {
  timezone: DEFAULT_TIMEZONE,
  dateFormat: 'DD MMM YYYY',
  language: 'en',
  approval: { requireForAll: true },
  notifications: { onPublishFailure: true, onPublish: false },
  duplicateWarning: true,
  messaging: { respectOptOut: true, frequencyCapEnabled: true, maxPromotional: 2, windowDays: 7 },
  ai: { enabled: true, requireHumanReview: true, monthlyLimit: 200 },
  automation: { globalPause: false },
} as const;
