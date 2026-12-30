/**
 * F08: writes the list of already-issued invoices whose CGST/SGST vs IGST split would differ under the corrected rule, for finance.
 * Read-only: no invoice is changed.
 *
 *   npx ts-node scripts/export-affected-invoices.ts > affected-invoices.csv
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { affectedInvoices, toCsv } from '../src/services/payments/invoiceAudit';

dotenv.config();

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  await mongoose.connect(process.env.MONGO_URI);
  const rows = await affectedInvoices();
  process.stdout.write(`${toCsv(rows)}\n`);
  console.error(`${rows.length} invoice(s) would have a different GST split.`);
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
