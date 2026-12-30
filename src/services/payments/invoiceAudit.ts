/**
 * F08: finance list of already-issued invoices whose GST split would be different under the corrected rule.
 *
 * Before the fix a buyer in the seller's own state who gave no GSTIN was charged IGST, because no state code was stored.
 * Issued invoices are legal documents and are NEVER changed by the fix. This reads them and reports, for each one, what was
 * charged and what the corrected rule gives, so finance can decide on credit notes / re-issue. Pure rule + one read query.
 */
import BillingInvoice from '../../models/BillingInvoice';
import { supplyTypeFor } from './tax';

export interface InvoiceSplitRow {
  invoiceId: string;
  number: string;
  issueDate: string;
  buyer: string;
  buyerState: string;
  sellerStateCode: string;
  charged: 'intra' | 'inter' | 'export';
  corrected: 'intra' | 'inter' | 'export';
  taxableMinor: number;
  igstMinor: number;
  cgstMinor: number;
  sgstMinor: number;
  currency: string;
}

type InvLike = {
  _id?: unknown; number?: string; kind?: string; issueDate?: Date | string; currency?: string; supplyType: 'intra' | 'inter' | 'export';
  seller?: { stateCode?: string }; buyer?: { legalName?: string; state?: string; stateCode?: string; country?: string; gstin?: string };
  taxableMinor?: number; igstMinor?: number; cgstMinor?: number; sgstMinor?: number;
};

/** The row for an issued invoice whose split changes under the corrected rule, else null. Credit notes are skipped. Pure. */
export function splitMismatch(inv: InvLike): InvoiceSplitRow | null {
  if (inv.kind && inv.kind !== 'invoice') return null;
  const corrected = supplyTypeFor(inv.seller?.stateCode, { country: inv.buyer?.country, state: inv.buyer?.state, stateCode: inv.buyer?.stateCode, gstin: inv.buyer?.gstin });
  if (corrected === inv.supplyType) return null;
  return {
    invoiceId: String(inv._id ?? ''), number: inv.number || '', issueDate: inv.issueDate ? new Date(inv.issueDate).toISOString().slice(0, 10) : '',
    buyer: inv.buyer?.legalName || '', buyerState: inv.buyer?.state || '', sellerStateCode: inv.seller?.stateCode || '',
    charged: inv.supplyType, corrected, taxableMinor: inv.taxableMinor || 0, igstMinor: inv.igstMinor || 0, cgstMinor: inv.cgstMinor || 0, sgstMinor: inv.sgstMinor || 0,
    currency: inv.currency || 'INR',
  };
}

export const CSV_HEADER = ['invoiceId', 'number', 'issueDate', 'buyer', 'buyerState', 'sellerStateCode', 'charged', 'corrected', 'currency', 'taxable', 'igst', 'cgst', 'sgst'];

const cell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
const major = (n: number) => (n / 100).toFixed(2);

/** CSV text for the rows (amounts in major units). Pure. */
export function toCsv(rows: InvoiceSplitRow[]): string {
  const lines = rows.map((r) => [r.invoiceId, r.number, r.issueDate, r.buyer, r.buyerState, r.sellerStateCode, r.charged, r.corrected, r.currency, major(r.taxableMinor), major(r.igstMinor), major(r.cgstMinor), major(r.sgstMinor)].map(cell).join(','));
  return [CSV_HEADER.join(','), ...lines].join('\n');
}

export async function affectedInvoices(): Promise<InvoiceSplitRow[]> {
  const out: InvoiceSplitRow[] = [];
  // Only invoices that charged IGST can be wrong in the direction the fault produced; the rule is still checked in full.
  const cursor = BillingInvoice.find({ kind: 'invoice', supplyType: 'inter' }).select('number kind issueDate currency supplyType seller.stateCode buyer taxableMinor igstMinor cgstMinor sgstMinor').lean().cursor();
  for await (const inv of cursor) { const r = splitMismatch(inv as any); if (r) out.push(r); }
  return out;
}
