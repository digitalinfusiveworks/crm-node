/**
 * Boots the real KeywordsFly API for Playwright:
 *   - an in-memory MongoDB on a fixed port (or E2E_MONGO_URI if provided)
 *   - seeds modules + the e2e super admin
 *   - listens on E2E_PORT
 * No cron jobs, no real email (sends fail softly — fixtures read OTPs from the DB),
 * no real S3 calls unless AWS env vars are deliberately provided.
 *
 *   npm run e2e:server
 */
// First: ignore the developer's own .env, so this behaves the same here and on CI.
require('../tests/setup/noDotenv');
import fs from 'fs';
import http from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { E2E_PORT, MONGO_DB, MONGO_PORT, SUPERADMIN, JWT_SECRET } from './support/env';

/** Playwright hides this server's output. During a local `npm run test:pr`, keep the start-up steps where they can be read. */
const started = Date.now();
function step(message: string): void {
  if (!process.env.CI && fs.existsSync('test-logs')) fs.appendFileSync('test-logs/e2e-server.log', `${((Date.now() - started) / 1000).toFixed(1)}s  ${message}\n`);
}

async function main() {
  step('starting');
  process.env.NODE_ENV = process.env.NODE_ENV || 'test';
  process.env.DOTENV_CONFIG_QUIET = 'true';
  process.env.JWT_SECRET = JWT_SECRET;
  // Main stores OTPs as an HMAC, so e2e can't read them back from the DB.
  // ALLOW_DEV_OTP (refused when NODE_ENV=production) makes every code 123456.
  process.env.ALLOW_DEV_OTP = 'true';
  process.env.EMAIL_DELIVERY_MODE = 'log';
  // Every spec signs up its own workspace from one address: far more than the real limit of 10 sign-ups an hour.
  process.env.RATE_LIMITS_OFF = 'true';
  // Same as CI and the Jest suites, whatever the developer's own .env says.
  process.env.ENFORCE_PLAN_LIMITS = 'false';
  // Marketing encrypts connected-account tokens with its own key; without one, connecting even a sandbox account is refused.
  process.env.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY || 'e2e-token-key-not-for-prod-0123456789abcdef';
  process.env.BILLING_JOBS_DISABLED = 'true';
  process.env.SUPERADMIN_NAME = SUPERADMIN.name;
  process.env.SUPERADMIN_EMAIL = SUPERADMIN.email;
  process.env.SUPERADMIN_PASSWORD = SUPERADMIN.password;
  // Keep a developer's real SMTP / AWS credentials out of e2e runs.
  for (const k of ['BREVO_SMTP_LOGIN', 'BREVO_SMTP_KEY', 'EMAIL_FROM_ADDRESS']) process.env[k] = '';

  let mongod: MongoMemoryServer | undefined;
  let uri = process.env.E2E_MONGO_URI;
  if (!uri) {
    mongod = await MongoMemoryServer.create({ instance: { port: MONGO_PORT, dbName: MONGO_DB } });
    uri = mongod.getUri();
  }
  step('MongoDB is up');
  await mongoose.connect(uri, { dbName: MONGO_DB });
  step('connected');

  // Import after env is set — app.ts calls dotenv.config() at load time.
  const { default: app } = await import('../src/app');
  // Same one-time initialisation src/index.ts performs (minus cron jobs).
  const { seedModules } = await import('../src/config/modules');
  const { seedSuperAdmin } = await import('../src/config/superadmin');
  const { initializeClientDocuments } = await import('../src/models/ClientDocument');
  const { initializeBrandAssets } = await import('../src/models/BrandAssetEvent');
  const { initializeFieldSales } = await import('../src/jobs/fieldSalesReminders');
  const { seedPlans } = await import('../src/services/entitlementService');
  const { seedModules: seedBillingModules } = await import('../src/services/payments/catalogService');
  const { seedSystemPopupTemplates } = await import('../src/services/popupFormService');
  step('app loaded');
  await initializeClientDocuments();
  await initializeBrandAssets();
  step('client documents + brand assets ready');
  await seedModules();
  await initializeFieldSales();
  await seedSuperAdmin();
  await seedPlans();
  await seedBillingModules();
  await seedSystemPopupTemplates();

  step('seeds done');
  const server = http.createServer(app);
  server.listen(E2E_PORT, () => {
    step('listening');
    console.log(`[e2e] API listening on http://127.0.0.1:${E2E_PORT} (db ${MONGO_DB})`);
  });
  server.on('error', (err) => { step(`could not listen: ${err.message}`); process.exit(1); });

  const shutdown = async () => {
    server.close();
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  step(`FAILED: ${err?.stack || err}`);
  console.error('[e2e] failed to start', err);
  process.exit(1);
});
