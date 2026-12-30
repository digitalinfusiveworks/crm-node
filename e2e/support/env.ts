/**
 * Single source of truth for the e2e environment. Every value can be
 * overridden from the shell / CI so the same specs run against:
 *   - the local throwaway server Playwright boots (default), or
 *   - a deployed staging API (set E2E_BASE_URL + E2E_MONGO_URI + super admin creds).
 *
 * NEVER point these at production — specs create and mutate data.
 */
export const E2E_PORT = Number(process.env.E2E_PORT || 8100);
export const BASE_URL = process.env.E2E_BASE_URL || `http://127.0.0.1:${E2E_PORT}`;

/** Fixtures read OTP codes straight from the DB, so they need the same database the API uses. */
export const MONGO_PORT = Number(process.env.E2E_MONGO_PORT || 27999);
export const MONGO_DB = process.env.E2E_MONGO_DB || 'keywordsfly-e2e';
export const MONGO_URI = process.env.E2E_MONGO_URI || `mongodb://127.0.0.1:${MONGO_PORT}/`;

export const SUPERADMIN = {
  name: 'E2E Super Admin',
  email: process.env.E2E_SUPERADMIN_EMAIL || 'superadmin@e2e.test',
  password: process.env.E2E_SUPERADMIN_PASSWORD || 'SuperAdmin#E2E1',
};

export const JWT_SECRET = process.env.E2E_JWT_SECRET || 'e2e-jwt-secret-not-for-prod-0123456789abcdef';

/** The fixed code issued when the server runs with ALLOW_DEV_OTP=true (see src/utils/otp.ts). */
export const E2E_OTP = process.env.E2E_OTP || '123456';
