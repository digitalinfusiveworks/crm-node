/**
 * Startup environment validation. A server that boots with a missing or weak
 * JWT_SECRET looks healthy until the first login fails (or, worse, signs
 * tokens anyone can forge) — so check once, loudly, before listening.
 */

export interface EnvReport { errors: string[]; warnings: string[] }

/** Secrets people paste from tutorials and never change. Compared lower-cased. */
const PLACEHOLDERS = [
  'secret', 'jwt_secret', 'jwtsecret', 'changeme', 'change-me', 'change_me', 'password',
  'your_jwt_secret', 'your-jwt-secret', 'your-secret', 'yoursecret', 'supersecret', 'mysecret',
  'example', 'test', 'dev', 'development', 'keywordsfly', 'keywordsfly-fallback-dev-key',
];

export const MIN_SECRET_LENGTH = 32;

export function weakSecretReason(secret: string): string | null {
  const s = secret.trim();
  if (s.length < MIN_SECRET_LENGTH) return `is only ${s.length} characters (use at least ${MIN_SECRET_LENGTH})`;
  if (PLACEHOLDERS.includes(s.toLowerCase())) return 'is a well-known placeholder';
  if (/^(.)\1+$/.test(s)) return 'is a single repeated character';
  return null;
}

export function validateEnv(env: NodeJS.ProcessEnv = process.env): EnvReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const prod = env.NODE_ENV === 'production';

  if (!env.MONGO_URI) errors.push('MONGO_URI is not set.');

  if (!env.JWT_SECRET || !env.JWT_SECRET.trim()) {
    errors.push('JWT_SECRET is not set. Every login and token check depends on it.');
  } else {
    const why = weakSecretReason(env.JWT_SECRET);
    if (why) {
      // A weak signing secret lets anyone forge a login token. Fatal in production;
      // a nudge elsewhere so local setups keep working.
      // ALLOW_WEAK_JWT_SECRET=true is an explicit escape hatch so a deploy is never
      // bricked — but replacing the secret is the real fix.
      (prod && env.ALLOW_WEAK_JWT_SECRET !== 'true' ? errors : warnings).push(`JWT_SECRET ${why}. Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`);
    }
  }

  if (env.DOCUMENT_ENCRYPTION_KEY) {
    const why = weakSecretReason(env.DOCUMENT_ENCRYPTION_KEY);
    if (why) warnings.push(`DOCUMENT_ENCRYPTION_KEY ${why}.`);
  } else if (prod) {
    warnings.push('DOCUMENT_ENCRYPTION_KEY is not set — PAN/Aadhaar numbers are being encrypted with a key derived from JWT_SECRET, so rotating JWT_SECRET would orphan them. Set a separate key (and keep it).');
  }

  if (prod && env.ALLOW_DEV_OTP === 'true') {
    warnings.push('ALLOW_DEV_OTP=true is set in production. It is ignored there, but remove it.');
  }

  if (prod && ['true', '1', 'on', 'yes'].includes((env.DEMO_PAYMENTS || '').trim().toLowerCase())) {
    warnings.push('DEMO_PAYMENTS is enabled in production — customers can activate paid plans without paying. Remove it unless this is a demo environment.');
  }

  return { errors, warnings };
}

/** Print the report; exit(1) on any error. Call once, right after dotenv. */
export function assertEnv(env: NodeJS.ProcessEnv = process.env): void {
  const { errors, warnings } = validateEnv(env);
  for (const w of warnings) console.warn(`[env] WARNING: ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`[env] ERROR: ${e}`);
    console.error('[env] Refusing to start. Fix the variables above (see .env.example).');
    process.exit(1);
  }
}
