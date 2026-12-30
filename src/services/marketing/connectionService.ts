import mongoose from 'mongoose';
import MarketingAutomation from '../../models/MarketingAutomation';
import MarketingConnection, { IMarketingConnection } from '../../models/MarketingConnection';
import MarketingPublishingJob from '../../models/MarketingPublishingJob';
import MarketingPost from '../../models/MarketingPost';
import { OAuthFamily, PROVIDER_CEILING, PROVIDER_LABEL, Provider, ProviderCapability, providerEnabled } from '../../config/marketing';
import { MarketingError, fail, notFound } from './errors';
import { AuditCtx, recordAudit } from './auditService';
import { derivePostStatus } from './postRules';
import { getAdapter, getOAuthAdapter } from './providers/registry';
import { AdapterContext, DiscoveredAccount, TokenSet } from './providers/types';
import { effectiveCapabilities } from './providers/registry';
import { getSettings } from './settingsService';
import { connectionAad, decryptToken, encryptToken } from './tokenCrypto';

const EXPIRING_SOON_MS = 7 * 86_400_000;

export function tokenState(expiresAt: Date | null | undefined, now = new Date()): 'ok' | 'expiring' | 'expired' | 'none' {
  if (!expiresAt) return 'none';
  if (expiresAt.getTime() <= now.getTime()) return 'expired';
  return expiresAt.getTime() - now.getTime() < EXPIRING_SOON_MS ? 'expiring' : 'ok';
}

/** What the browser may see. No token, no cipher, no raw metadata beyond a safe allow-list. */
export function publicConnection(c: IMarketingConnection, pausedProviders: string[] = []) {
  const md: Record<string, any> = c.metadata ?? {};
  const safeMeta: Record<string, any> = {};
  for (const k of ['pageId', 'igUserId', 'wabaId', 'wabaName', 'phoneNumberId', 'displayPhoneNumber', 'verifiedName', 'qualityRating', 'webhookSubscribed']) if (md[k] !== undefined) safeMeta[k] = md[k];
  const capabilities = effectiveCapabilities({ provider: c.provider, scopes: c.scopes, status: c.status, sandbox: c.sandbox }, { pausedProviders });
  const missing = (PROVIDER_CEILING[c.provider] ?? []).filter((x: ProviderCapability) => !capabilities.includes(x));
  return {
    id: String(c._id), provider: c.provider, providerLabel: PROVIDER_LABEL[c.provider], displayName: c.displayName, username: c.username ?? null,
    accountType: c.accountType, avatarUrl: c.avatarUrl ?? null, status: c.status, statusReason: c.statusReason ?? null,
    capabilities, unavailableCapabilities: missing, scopes: c.scopes,
    tokenExpiresAt: c.tokenExpiresAt ?? null, tokenState: tokenState(c.tokenExpiresAt), lastSyncedAt: c.lastSyncedAt ?? null,
    parentConnectionId: c.parentConnectionId ? String(c.parentConnectionId) : null, sandbox: c.sandbox, metadata: safeMeta,
    paused: pausedProviders.includes(c.provider), createdAt: c.createdAt,
  };
}

export async function listConnections(workspaceId: string, opts: { includeDisconnected?: boolean } = {}) {
  const [rows, settings] = await Promise.all([
    MarketingConnection.find({ workspaceId, ...(opts.includeDisconnected ? {} : { status: { $ne: 'disconnected' } }) }).sort({ provider: 1, displayName: 1 }),
    getSettings(workspaceId),
  ]);
  return rows.map((r) => publicConnection(r, settings.pausedProviders));
}

export async function loadConnection(workspaceId: string, id: string): Promise<IMarketingConnection> {
  if (!mongoose.isValidObjectId(id)) return notFound('Connection');
  const c = await MarketingConnection.findOne({ _id: id, workspaceId });
  return c ?? notFound('Connection');
}

/** Everything a provider call needs, after re-checking that the call is still allowed. Used by workers too. */
export async function adapterContext(workspaceId: string, connectionId: string | mongoose.Types.ObjectId, opts: { need?: ProviderCapability } = {}) {
  const conn = await MarketingConnection.findOne({ _id: connectionId, workspaceId }).select('+accessTokenCipher');
  if (!conn) return fail('RESOURCE_NOT_FOUND', 'This account is no longer connected.');
  const settings = await getSettings(workspaceId);
  if (conn.status === 'disconnected') return fail('CONNECTION_REAUTH_REQUIRED', `${conn.displayName} was disconnected.`);
  if (conn.status !== 'connected') return fail('CONNECTION_REAUTH_REQUIRED', `${conn.displayName} needs to be reconnected.`);
  if (!providerEnabled(conn.provider)) return fail('PROVIDER_NOT_ENABLED', `${PROVIDER_LABEL[conn.provider]} is switched off on this server.`);
  if (settings.pausedProviders.includes(conn.provider)) return fail('MARKETING_PAUSED', `${PROVIDER_LABEL[conn.provider]} is paused for this workspace.`);
  // Short-lived tokens (X ~2 h, Google ~1 h, TikTok ~24 h) are extended on use, before they lapse, where the platform allows it.
  if (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() <= Date.now() + 5 * 60_000 && (await refreshConnectionToken(conn._id)) === 'refreshed') {
    const fresh = await MarketingConnection.findById(conn._id).select('+accessTokenCipher');
    if (fresh) { conn.accessTokenCipher = fresh.accessTokenCipher; conn.tokenExpiresAt = fresh.tokenExpiresAt; }
  }
  if (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() <= Date.now()) {
    await markNeedsReauth(conn._id, 'The access token expired.');
    return fail('CONNECTION_REAUTH_REQUIRED', `${conn.displayName} needs to be reconnected (its access expired).`);
  }
  const adapter = getAdapter(conn.provider);
  if (!adapter) return fail('UNSUPPORTED_CAPABILITY', `${PROVIDER_LABEL[conn.provider]} is not available yet.`);
  if (opts.need) {
    const caps = effectiveCapabilities({ provider: conn.provider, scopes: conn.scopes, status: conn.status }, { pausedProviders: settings.pausedProviders });
    if (!caps.includes(opts.need)) return fail('UNSUPPORTED_CAPABILITY', 'Not available through this platform connection.', { capability: opts.need });
  }
  let accessToken: string;
  try {
    accessToken = decryptToken(conn.accessTokenCipher || '', connectionAad(workspaceId, conn.provider, conn.providerAccountId));
  } catch {
    // Wrong key, corrupted or tampered ciphertext — never guess; ask the person to reconnect.
    await markNeedsReauth(conn._id, 'Stored credentials could not be read.');
    return fail('CONNECTION_REAUTH_REQUIRED', `${conn.displayName} needs to be reconnected.`);
  }
  const ctx: AdapterContext = {
    accessToken,
    connection: { id: String(conn._id), workspaceId, provider: conn.provider, providerAccountId: conn.providerAccountId, displayName: conn.displayName, scopes: conn.scopes, metadata: conn.metadata ?? {} },
  };
  return { ctx, adapter, connection: conn, settings };
}

export async function markNeedsReauth(connectionId: mongoose.Types.ObjectId | string, reason: string): Promise<void> {
  await MarketingConnection.updateOne({ _id: connectionId, status: 'connected' }, { $set: { status: 'needs_reauth', statusReason: reason.slice(0, 200), lastErrorAt: new Date() } });
}
export async function markSynced(connectionId: mongoose.Types.ObjectId | string): Promise<void> {
  await MarketingConnection.updateOne({ _id: connectionId }, { $set: { lastSyncedAt: new Date() } });
}

/** Create or revive one connection per discovered account. Tokens are encrypted, bound to the row they belong to. */
export async function upsertDiscovered(ctx: AuditCtx, family: OAuthFamily | 'sandbox', accounts: DiscoveredAccount[], tokens: TokenSet | null, subscribed: boolean[] = []): Promise<IMarketingConnection[]> {
  const out: IMarketingConnection[] = [];
  for (let i = 0; i < accounts.length; i++) {
    const a = accounts[i];
    const adapter = getAdapter(a.provider);
    const granted = adapter ? adapter.capabilitiesForScopes(a.scopes).filter((c) => PROVIDER_CEILING[a.provider].includes(c) && adapter.implemented.includes(c)) : [];
    const aad = connectionAad(ctx.workspaceId, a.provider, a.providerAccountId);
    const doc = await MarketingConnection.findOneAndUpdate(
      { workspaceId: ctx.workspaceId, provider: a.provider, providerAccountId: a.providerAccountId },
      {
        $set: {
          oauthFamily: family, displayName: a.displayName, username: a.username ?? null, avatarUrl: a.avatarUrl ?? null, accountType: a.accountType,
          scopes: a.scopes, grantedCapabilities: granted, accessTokenCipher: encryptToken(a.accessToken, aad),
          refreshTokenCipher: a.refreshToken ? encryptToken(a.refreshToken, aad) : null, tokenExpiresAt: a.tokenExpiresAt ?? tokens?.expiresAt ?? null,
          status: granted.length ? 'connected' : 'limited', statusReason: granted.length ? null : 'No usable permissions were granted.', disconnectedAt: null,
          metadata: { ...a.metadata, webhookSubscribed: subscribed[i] ?? null }, sandbox: a.provider === 'sandbox',
          createdBy: ctx.actor?.id ?? null, createdByModel: ctx.actor?.model ?? null,
          parentConnectionId: a.parentIndex !== undefined ? out[a.parentIndex]?._id ?? null : null,
        },
        $setOnInsert: { workspaceId: ctx.workspaceId, provider: a.provider, providerAccountId: a.providerAccountId },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    out.push(doc as IMarketingConnection);
    await recordAudit(ctx, 'connection.connected', 'connection', doc!._id, { provider: a.provider, account: a.displayName, capabilities: granted });
  }
  return out;
}

/**
 * Disconnect: forget our access and stop everything that depended on it.
 * Deliberately does NOT call the provider's revoke endpoint — on Meta that removes the app
 * for the whole login and would silently break every OTHER Page connected through it.
 */
export async function disconnect(ctx: AuditCtx, id: string): Promise<{ cancelledPosts: number; pausedAutomations: number }> {
  const conn = await loadConnection(ctx.workspaceId, id);
  await MarketingConnection.updateOne({ _id: conn._id }, { $set: { status: 'disconnected', disconnectedAt: new Date(), accessTokenCipher: null, refreshTokenCipher: null, statusReason: 'Disconnected by a user.' } });
  const cancelledPosts = await cancelWorkForConnection(conn._id as mongoose.Types.ObjectId, ctx.workspaceId, 'The account was disconnected.');
  const paused = await MarketingAutomation.updateMany(
    { workspaceId: ctx.workspaceId, isDeleted: false, status: 'published', 'graph.trigger.connectionId': String(conn._id) },
    { $set: { status: 'needs_review', pausedReason: `${conn.displayName} was disconnected.` } },
  );
  await recordAudit(ctx, 'connection.disconnected', 'connection', conn._id, { provider: conn.provider, account: conn.displayName, cancelledPosts, pausedAutomations: paused.modifiedCount });
  return { cancelledPosts, pausedAutomations: paused.modifiedCount };
}

/** Cancel queued/uncertain jobs for a connection and recompute the posts they belonged to. */
export async function cancelWorkForConnection(connectionId: mongoose.Types.ObjectId, workspaceId: string, reason: string): Promise<number> {
  const jobs = await MarketingPublishingJob.find({ workspaceId, connectionId, status: { $in: ['queued', 'uncertain'] } }).select('_id postId targetId').lean();
  if (!jobs.length) return 0;
  await MarketingPublishingJob.updateMany({ _id: { $in: jobs.map((j) => j._id) }, status: { $in: ['queued', 'uncertain'] } }, { $set: { status: 'cancelled', cancelledAt: new Date(), lastErrorSafe: reason } });
  const postIds = [...new Set(jobs.map((j) => String(j.postId)))];
  for (const pid of postIds) {
    const post = await MarketingPost.findOne({ _id: pid, workspaceId });
    if (!post) continue;
    for (const t of post.targets) if (String(t.connectionId) === String(connectionId) && ['scheduled', 'pending', 'publishing'].includes(t.status)) { t.status = 'cancelled'; t.errorMessageSafe = reason; }
    post.status = derivePostStatus(post.targets);
    await post.save();
  }
  return postIds.length;
}

export { MarketingError };
export type { Provider };


/**
 * Extends a connection's token before it expires, where the platform allows it (Meta/WhatsApp long-lived tokens).
 * 'unsupported' = nothing to do for this connection; 'failed' = the platform refused, so the person must reconnect.
 * The new token is encrypted with the same per-connection binding; nothing is logged.
 */
export async function refreshConnectionToken(connectionId: mongoose.Types.ObjectId | string): Promise<'refreshed' | 'unsupported' | 'failed'> {
  const conn = await MarketingConnection.findById(connectionId).select('+accessTokenCipher +refreshTokenCipher');
  if (!conn || conn.status !== 'connected' || !conn.accessTokenCipher || !conn.oauthFamily) return 'unsupported';
  const oa = getOAuthAdapter(conn.oauthFamily as any);
  if (!oa?.refreshToken) return 'unsupported';
  try {
    const aad = connectionAad(conn.workspaceId, conn.provider, conn.providerAccountId);
    const next = await oa.refreshToken(decryptToken(conn.accessTokenCipher, aad), conn.refreshTokenCipher ? decryptToken(conn.refreshTokenCipher, aad) : null);
    // Some providers (X, TikTok) rotate the refresh token on every refresh: the new one must replace the old or the next refresh fails.
    await MarketingConnection.updateOne({ _id: conn._id }, { $set: { accessTokenCipher: encryptToken(next.accessToken, aad), tokenExpiresAt: next.expiresAt ?? null, ...(next.refreshToken ? { refreshTokenCipher: encryptToken(next.refreshToken, aad) } : {}) }, $unset: { 'metadata.expiryNotifiedAt': '' } });
    return 'refreshed';
  } catch { return 'failed'; }
}
