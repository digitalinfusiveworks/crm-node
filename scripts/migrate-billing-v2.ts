/**
 * Moves Razorpay-only "Premium" billing data to the multi-gateway model.
 * The same migration also runs automatically on server boot (idempotent);
 * use this to preview it first.
 *
 *   npx ts-node scripts/migrate-billing-v2.ts --dry-run
 *   npx ts-node scripts/migrate-billing-v2.ts
 *
 * LEGACY_PREMIUM_PLAN_CODE (default 'growth') picks the tier Premium maps to.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { migrateLegacyBilling } from '../src/services/payments/legacyMigration';
import { seedPlans } from '../src/services/entitlementService';
import { seedModules } from '../src/services/payments/catalogService';

dotenv.config();

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  await mongoose.connect(process.env.MONGO_URI);
  if (!dryRun) { await seedPlans(); await seedModules(); }
  const log = await migrateLegacyBilling({ dryRun });
  console.log(log.length ? log.join('\n') : 'Nothing to migrate.');
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
