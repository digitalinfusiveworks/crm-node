import { PassThrough } from 'stream';
import { streamCommercialDocumentPdf, PdfDocumentInput } from '../../../src/utils/pdfDocument';

function fakeRes() {
  const stream: any = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(c));
  stream.headers = {} as Record<string, string>;
  stream.setHeader = (k: string, v: string) => { stream.headers[k] = v; };
  stream.body = () => Buffer.concat(chunks);
  return stream;
}

const base: PdfDocumentInput = {
  docType: 'Quotation',
  docNumber: 'QT-2026-0001',
  docDate: new Date('2026-06-01'),
  secondaryDateLabel: 'Valid Until',
  secondaryDate: new Date('2026-06-30'),
  company: { name: 'Acme Pvt Ltd', email: 'a@acme.test', gstin: '29ABCDE1234F1Z5' },
  client: { name: 'Globex', contactName: 'Hank', email: 'h@globex.test' },
  items: [{ name: 'SEO Retainer', description: 'Monthly', quantity: 1, unit: 'month', unitPrice: 50000, discountAmount: 0, taxAmount: 9000, lineTotal: 59000 }],
  currency: 'INR',
  subtotal: 50000,
  totalDiscount: 0,
  totalTax: 9000,
  grandTotal: 59000,
};

describe('utils/pdfDocument — streamCommercialDocumentPdf', () => {
  it('TC-UNIT-PDF-001 streams a valid PDF with inline disposition named after the doc number', async () => {
    const res = fakeRes();
    await streamCommercialDocumentPdf(res, base);
    expect(res.headers['Content-Type']).toBe('application/pdf');
    expect(res.headers['Content-Disposition']).toBe('inline; filename="QT-2026-0001.pdf"');
    const body: Buffer = res.body();
    expect(body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(body.subarray(-6).toString()).toContain('%%EOF');
  });

  it('TC-UNIT-PDF-002 renders an invoice with payments, signature, notes, terms and many pages', async () => {
    const res = fakeRes();
    const items = Array.from({ length: 60 }, (_, i) => ({ ...base.items[0], name: `Line ${i + 1}` }));
    await streamCommercialDocumentPdf(res, {
      ...base,
      docType: 'Invoice',
      docNumber: 'INV-2026-0001',
      secondaryDateLabel: 'Due Date',
      currency: 'USD',
      items,
      totalDiscount: 10,
      amountPaid: 100,
      amountDue: 50,
      referenceNote: 'Reference Quotation: QT-2026-0001',
      notes: 'Thank you',
      terms: 'Net 30',
      signature: { signerName: 'Hank Scorpio', signerEmail: 'h@globex.test', signedAt: new Date('2026-06-02') },
    });
    const pages = (res.body().toString('latin1').match(/\/Type \/Page\b/g) || []).length;
    expect(pages).toBeGreaterThan(1);
  });

  it('TC-UNIT-PDF-003 renders a status note when there is no signature', async () => {
    const res = fakeRes();
    await expect(streamCommercialDocumentPdf(res, { ...base, currency: 'AED', statusNote: 'This quotation was rejected' })).resolves.toBeUndefined();
  });
});
