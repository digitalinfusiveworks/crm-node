/**
 * Data fixes for the billing fault fixes (F01 reprice slot, F06 coupon terms, F10 billing day, and F07/F08 buyer country + state).
 * Idempotent. Run it against a COPY of production first, with --dry-run, and read the log.
 *
 *   npx ts-node scripts/migrate-billing-faults.ts --dry-run
 *   npx ts-node scripts/migrate-billing-faults.ts
 *
 * Buyer details that can't be mapped to a country or state are listed for manual review and left untouched.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { runBillingFaultMigrations, ensureMultiSubscriptionIndex } from '../src/services/payments/faultMigrations';
import { migrateBuyerGeo } from '../src/services/payments/buyerGeoMigration';

dotenv.config();

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  await mongoose.connect(process.env.MONGO_URI);
  if (!dryRun) { await ensureMultiSubscriptionIndex(); console.log('Subscription index: one live MAIN plan per workspace + any number of extra purchases.'); }
  const log = [...await runBillingFaultMigrations({ dryRun }), ...await migrateBuyerGeo({ dryRun })];
  console.log(log.length ? log.join('\n') : 'Nothing to migrate.');
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
