import crypto from 'crypto';
import { MarketingError } from './errors';

/**
 * Encryption for provider tokens (OAuth access / refresh tokens).
 *
 * Deliberately separate from utils/encryption.ts (identity documents):
 *   - its own key  (TOKEN_ENCRYPTION_KEY) and its own scrypt salt, so a leak or
 *     rotation of one never touches the other;
 *   - a key id in the payload, so rotation is "set the new key, keep the old one
 *     in TOKEN_ENCRYPTION_KEY_PREVIOUS" — old rows still decrypt and are
 *     re-encrypted next time they are refreshed;
 *   - AES-GCM *associated data* binds a ciphertext to the connection it belongs
 *     to, so a token copied from workspace A's row into workspace B's fails to
 *     decrypt instead of quietly working.
 *
 * Payload: v1.<keyId>.<iv>.<tag>.<ciphertext>   (base64url, dot separated)
 */
const SALT = 'cubigent-marketing-token-v1';
const derived = new Map<string, Buffer>();

function derive(secret: string): { id: string; key: Buffer } {
  const id = crypto.createHash('sha256').update(secret).digest('hex').slice(0, 8);
  let key = derived.get(id);
  if (!key) { key = crypto.scryptSync(secret, SALT, 32); derived.set(id, key); }
  return { id, key };
}

function secrets(): { primary: string | null; previous: string[] } {
  const primary = process.env.TOKEN_ENCRYPTION_KEY?.trim() || null;
  const previous = (process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return { primary, previous };
}

/** True when a dedicated key is configured. In production this must be true before any account is connected. */
export function tokenKeyConfigured(): boolean {
  return !!secrets().primary;
}

function primaryKey(): { id: string; key: Buffer } {
  const { primary } = secrets();
  if (primary) return derive(primary);
  // Local development convenience only. A key derived from JWT_SECRET orphans every token when that secret rotates.
  if (process.env.NODE_ENV !== 'production' && process.env.JWT_SECRET) return derive(`dev-fallback:${process.env.JWT_SECRET}`);
  throw new MarketingError('INTERNAL_ERROR', 'Token encryption is not configured on the server.', { reason: 'TOKEN_ENCRYPTION_KEY missing' });
}

export function encryptToken(plain: string, aad: string): string {
  const { id, key } = primaryKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', id, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

export function decryptToken(payload: string, aad: string): string {
  const parts = String(payload || '').split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') throw new Error('Malformed token payload');
  const [, keyId, iv, tag, ct] = parts;
  const { primary, previous } = secrets();
  const candidates = [primary, ...previous].filter((s): s is string => !!s).map(derive);
  if (!primary && process.env.NODE_ENV !== 'production' && process.env.JWT_SECRET) candidates.push(derive(`dev-fallback:${process.env.JWT_SECRET}`));
  const match = candidates.find((c) => c.id === keyId);
  if (!match) throw new Error('No key available for this token (was the key rotated without keeping the old one?)');
  const decipher = crypto.createDecipheriv('aes-256-gcm', match.key, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

/** True if this payload was written with a key that is no longer the primary — re-encrypt it on next write. */
export function needsReencrypt(payload: string): boolean {
  const { primary } = secrets();
  if (!primary) return false;
  return String(payload).split('.')[1] !== derive(primary).id;
}

/** The AAD for a connection's tokens: ties the ciphertext to one workspace + provider account. */
export const connectionAad = (workspaceId: unknown, provider: string, providerAccountId: string): string =>
  `conn:${String(workspaceId)}:${provider}:${providerAccountId}`;

// ── small crypto helpers used by OAuth and webhooks ─────────────────────────
export const randomToken = (bytes = 32): string => crypto.randomBytes(bytes).toString('base64url');
export const sha256Hex = (v: string): string => crypto.createHash('sha256').update(v).digest('hex');
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a); const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Scrub anything that looks like a credential from text bound for logs or error
 * messages. Defence in depth: provider adapters should never put a token in a
 * message, but a URL echoed in a library error often has one in its query string.
 */
export function redactSecrets(text: unknown): string {
  return String(text ?? '')
    .replace(/(access_token|refresh_token|client_secret|code|fb_exchange_token|input_token|appsecret_proof)=([^&\s"']+)/gi, '$1=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bEAA[A-Za-z0-9]{20,}\b/g, '[redacted-token]')
    .replace(/"(access_token|refresh_token|client_secret)"\s*:\s*"[^"]+"/gi, '"$1":"[redacted]"');
}
