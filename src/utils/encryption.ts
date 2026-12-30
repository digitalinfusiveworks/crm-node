// D-32: Data Encryption at Rest
import crypto from 'crypto';

const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'default-encryption-key-change-me';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;


/**
 * D-32: Encrypt sensitive field
 */
export function encryptField(plaintext: string): string {
  if (!plaintext) return plaintext;

  try {
    const iv = crypto.randomBytes(IV_LENGTH);
    const key = crypto.scryptSync(ENCRYPTION_KEY, 'salt', 32);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

    let encrypted = cipher.update(plaintext, 'utf-8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag();

    // Format: iv:authTag:encrypted
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
  } catch (error) {
    console.error('Encryption error:', error);
    return plaintext; // Fall back to plaintext if encryption fails
  }
}

/**
 * D-32: Decrypt sensitive field
 */
export function decryptField(encrypted: string): string {
  if (!encrypted || !encrypted.includes(':')) return encrypted;

  try {
    const parts = encrypted.split(':');
    if (parts.length !== 3) return encrypted;

    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const encryptedData = parts[2];

    const key = crypto.scryptSync(ENCRYPTION_KEY, 'salt', 32);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);

    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedData, 'hex', 'utf-8');
    decrypted += decipher.final('utf-8');

    return decrypted;
  } catch (error) {
    console.error('Decryption error:', error);
    return encrypted; // Return encrypted value if decryption fails
  }
}

/**
 * D-32: Encrypt object fields
 */
export function encryptObject(obj: any, fieldsToEncrypt: string[]): any {
  const encrypted = { ...obj };

  for (const field of fieldsToEncrypt) {
    if (encrypted[field]) {
      encrypted[field] = encryptField(encrypted[field]);
    }
  }

  encrypted.encrypted = true;
  return encrypted;
}

/**
 * D-32: Decrypt object fields
 */
export function decryptObject(obj: any, fieldsToDecrypt: string[]): any {
  const decrypted = { ...obj };

  for (const field of fieldsToDecrypt) {
    if (decrypted[field]) {
      decrypted[field] = decryptField(decrypted[field]);
    }
  }

  return decrypted;
}

/**
 * D-32: Hash sensitive data (one-way)
 */
export function hashField(plaintext: string): string {
  return crypto.createHash('sha256').update(plaintext).digest('hex');
}

/**
 * D-32: Check if field is encrypted
 */
export function isFieldEncrypted(value: string): boolean {
  return typeof value === 'string' && value.includes(':') && value.split(':').length === 3;
}

/** Strict helpers used for Google Calendar tokens (the meetings module). Unlike encryptField, these never fall back to
 *  plaintext and never use a built-in key: if no secret is configured they throw, so a token is never stored unprotected.
 *  Same "iv:authTag:ciphertext" hex format. */
function valueKey(): Buffer {
  const secret = process.env.DOCUMENT_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!secret) throw new Error('ENCRYPTION_KEY (or DOCUMENT_ENCRYPTION_KEY / JWT_SECRET) must be set to store Google tokens');
  return crypto.scryptSync(secret, 'kwf-identity-doc-salt', 32);
}
export function encryptValue(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', valueKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}
export function decryptValue(payload: string): string {
  const [ivHex, authTagHex, dataHex] = String(payload || '').split(':');
  if (!ivHex || !authTagHex || !dataHex) throw new Error('Malformed encrypted payload');
  const decipher = crypto.createDecipheriv('aes-256-gcm', valueKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}
