import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';

/**
 * Server-side logout (D-07). A signed-out token is remembered until it would have expired anyway, so a copy of it
 * (a stolen header, another tab, a log) stops working the moment the person signs out. Only a SHA-256 of the token is
 * stored — the collection can't be used to sign in — and MongoDB's TTL index removes each row on its own.
 */
interface RevokedDoc { _id: string; expiresAt: Date }
const RevokedToken = mongoose.models.RevokedToken || mongoose.model<RevokedDoc>(
  'RevokedToken',
  new Schema<RevokedDoc>({ _id: { type: String }, expiresAt: { type: Date, index: { expireAfterSeconds: 0 } } }, { versionKey: false }),
);

export const tokenFingerprint = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

/** Remember a token until `expSeconds` (the JWT's exp claim, seconds since epoch). */
export async function revokeToken(token: string, expSeconds?: number): Promise<void> {
  const expiresAt = expSeconds ? new Date(expSeconds * 1000) : new Date(Date.now() + 24 * 60 * 60 * 1000);
  await RevokedToken.updateOne({ _id: tokenFingerprint(token) }, { $set: { expiresAt } }, { upsert: true });
}

export async function isTokenRevoked(token: string): Promise<boolean> {
  return !!(await RevokedToken.exists({ _id: tokenFingerprint(token) }));
}
