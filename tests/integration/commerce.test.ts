/**
 * Commercial flow — Service Catalog → Quotation (send / public view / accept /
 * sign / reject) → Invoice → Payments, plus PDFs and public links.
 */
import Quotation from '../../src/models/Quotation';
import Invoice from '../../src/models/Invoice';
import { api, as } from '../helpers/api';
import { createOwner, createMember, missingId, FULL, READ_ONLY } from '../helpers/factories';

async function catalog(token: string) {
  const cat = (await as(token).post('/api/catalog/categories').send({ name: 'Marketing' })).body;
  const svc = (await as(token).post('/api/catalog/services').send({
    name: 'SEO Retainer', categoryId: cat._id, unit: 'month', basePrice: 50000, taxRatePercent: 18, sku: 'seo-01',
  })).body;
  return { cat, svc };
}

async function client(token: string) {
  return (await as(token).post('/api/clients').send({ companyName: 'Globex', contactEmail: 'buyer@globex.test' })).body.client;
}

const pdfParser = (res: any, cb: (err: any, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

describe('Service catalog (/api/catalog)', () => {
  it('TC-CAT-001 @smoke creates categories and services (SKU upper-cased, price history started)', async () => {
    const owner = await createOwner();
    const { cat, svc } = await catalog(owner.token);
    expect(cat).toMatchObject({ name: 'Marketing', status: 'Active' });
    expect(svc).toMatchObject({ name: 'SEO Retainer', sku: 'SEO-01', basePrice: 50000, status: 'Active', discountType: 'percentage' });
    expect(svc.priceHistory).toHaveLength(1);
    expect((await as(owner.token).get('/api/catalog/services')).status).toBe(200);
    expect((await as(owner.token).get(`/api/catalog/services/${svc._id}`)).body.name).toBe('SEO Retainer');
  });

  it.each([
    [{ name: '' }, 'Service name is required'],
    [{ categoryId: 'x' }, 'A valid category is required'],
    [{ unit: '' }, 'Unit is required'],
    [{ basePrice: -1 }, 'Base price is required and cannot be negative'],
    [{ taxRatePercent: 120 }, 'Tax rate must be between 0 and 100'],
    [{ discountType: 'bogo' }, 'Invalid discount type'],
  ])('TC-CAT-002 service validation %j', async (o, message) => {
    const owner = await createOwner();
    const cat = (await as(owner.token).post('/api/catalog/categories').send({ name: 'C' })).body;
    const res = await as(owner.token).post('/api/catalog/services').send({ name: 'S', categoryId: cat._id, unit: 'hr', basePrice: 1, ...o });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-CAT-003 duplicate category name / SKU → 409; category in use cannot be deleted', async () => {
    const owner = await createOwner();
    const { cat } = await catalog(owner.token);
    expect((await as(owner.token).post('/api/catalog/categories').send({ name: 'Marketing' })).status).toBe(409);
    expect((await as(owner.token).post('/api/catalog/services').send({ name: 'Other', categoryId: cat._id, unit: 'x', basePrice: 1, sku: 'SEO-01' })).status).toBe(409);
    expect((await as(owner.token).delete(`/api/catalog/categories/${cat._id}`)).status).toBe(409);
    expect((await as(owner.token).post('/api/catalog/categories').send({})).status).toBe(400);
  });

  it('TC-CAT-004 price changes append price history; duplicate and bulk status', async () => {
    const owner = await createOwner();
    const { svc } = await catalog(owner.token);
    const upd = await as(owner.token).put(`/api/catalog/services/${svc._id}`).send({ basePrice: 55000 });
    expect(upd.status).toBe(200);
    expect(upd.body.priceHistory).toHaveLength(2);
    expect((await as(owner.token).post(`/api/catalog/services/${svc._id}/duplicate`)).status).toBe(201);
    const bulk = await as(owner.token).patch('/api/catalog/services/bulk-status').send({ ids: [svc._id, 'bad'], status: 'Inactive' });
    expect(bulk.body.modifiedCount).toBe(1);
    expect((await as(owner.token).patch('/api/catalog/services/bulk-status').send({ ids: [svc._id], status: 'Gone' })).status).toBe(400);
    expect((await as(owner.token).patch('/api/catalog/services/bulk-status').send({ ids: [], status: 'Active' })).status).toBe(400);
  });

  it('TC-CAT-005 RBAC (catalog permission) and isolation', async () => {
    const owner = await createOwner();
    const { svc } = await catalog(owner.token);
    const reader = await createMember(owner, { permissions: { catalog: READ_ONLY } });
    expect((await as(reader.token).get('/api/catalog/services')).status).toBe(200);
    expect((await as(reader.token).delete(`/api/catalog/services/${svc._id}`)).status).toBe(403);
    expect((await as((await createOwner()).token).get(`/api/catalog/services/${svc._id}`)).status).toBe(404);
  });
});

describe('Quotations (/api/quotations)', () => {
  async function draft(token: string, extra: Record<string, any> = {}) {
    const { svc } = await catalog(token);
    const c = await client(token);
    const res = await as(token).post('/api/quotations').send({
      clientId: c._id,
      validUntil: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      items: [
        { serviceId: svc._id, quantity: 2, discountType: 'percentage', discountValue: 10 },
        { name: 'Setup fee', unit: 'one-time', quantity: 1, unitPrice: 5000, taxRatePercent: 18 },
      ],
      ...extra,
    });
    expect(res.status).toBe(201);
    return res.body;
  }

  it('TC-QUO-001 @smoke creates a draft with server-computed totals and a numbered QT id', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    expect(q).toMatchObject({ status: 'Draft', quotationNumber: `QT-${new Date().getFullYear()}-0001` });
    // line 1: 2×50,000 = 100,000 −10% = 90,000 +18% = 106,200; line 2: 5,000 +18% = 5,900
    expect(q).toMatchObject({ subtotal: 105000, totalDiscount: 10000, totalTax: 17100, grandTotal: 112100 });
    expect(q.items[0]).toMatchObject({ name: 'SEO Retainer', unit: 'month', unitPrice: 50000, lineTotal: 106200 });
    expect(q.publicToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it('TC-QUO-002 numbering increments per workspace', async () => {
    const owner = await createOwner();
    await draft(owner.token);
    const c = (await Quotation.findOne({ workspaceId: owner.id }))!.clientId;
    const second = await as(owner.token).post('/api/quotations').send({ clientId: String(c), validUntil: '2030-01-01', items: [{ name: 'X', unit: 'u', quantity: 1, unitPrice: 1 }] });
    expect(second.body.quotationNumber).toMatch(/-0002$/);
  });

  it.each([
    [{ clientId: 'nope' }, 'A valid client is required'],
    [{ clientId: missingId() }, 'Client not found in your workspace'],
    [{ validUntil: 'soon' }, 'A valid "valid until" date is required'],
    [{ items: [] }, 'At least one line item is required'],
    [{ items: [{ unit: 'u', quantity: 1, unitPrice: 1 }] }, 'Line 1: name is required'],
    [{ items: [{ name: 'X', unit: 'u', quantity: 0, unitPrice: 1 }] }, 'Line 1: quantity must be greater than zero'],
    [{ items: [{ name: 'X', unit: 'u', quantity: 1, unitPrice: 1, taxRatePercent: 150 }] }, 'Line 1: Tax rate must be between 0 and 100'],
    [{ items: [{ serviceId: missingId(), quantity: 1 }] }, 'Line 1: service not found in your catalog'],
  ])('TC-QUO-003 validation %j', async (o, message) => {
    const owner = await createOwner();
    const c = await client(owner.token);
    const res = await as(owner.token).post('/api/quotations').send({ clientId: c._id, validUntil: '2030-01-01', items: [{ name: 'X', unit: 'u', quantity: 1, unitPrice: 1 }], ...o });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-QUO-004 @smoke send → public view (Viewed) → sign (Accepted + signature) → locked for edits', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    expect((await as(owner.token).post(`/api/quotations/${q._id}/send`)).body.status).toBe('Sent');
    expect((await as(owner.token).post(`/api/quotations/${q._id}/send`)).status).toBe(409);

    const pub = await api().get(`/api/public/quotations/${q.publicToken}`);
    expect(pub.status).toBe(200);
    expect(pub.body.status).toBe('Viewed');

    expect((await api().post(`/api/public/quotations/${q.publicToken}/sign`).send({ signerName: 'Hank' })).status).toBe(400);
    const signed = await api().post(`/api/public/quotations/${q.publicToken}/sign`).send({ signerName: 'Hank Scorpio', signerEmail: 'hank@globex.test' });
    expect(signed.status).toBe(200);
    expect(signed.body).toMatchObject({ status: 'Accepted', signature: { status: 'Signed' } });
    expect((await api().post(`/api/public/quotations/${q.publicToken}/sign`).send({ signerName: 'x', signerEmail: 'y' })).status).toBe(409);
    expect((await as(owner.token).put(`/api/quotations/${q._id}`).send({ notes: 'x' })).status).toBe(409);
  });

  it('TC-QUO-005 public reject; cannot accept/reject from Draft; unknown token → 404', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    expect((await api().post(`/api/public/quotations/${q.publicToken}/accept`)).status).toBe(409);
    await as(owner.token).post(`/api/quotations/${q._id}/send`).expect(200);
    const rej = await api().post(`/api/public/quotations/${q.publicToken}/reject`).send({ reason: 'Too pricey' });
    expect(rej.body.status).toBe('Rejected');
    expect((await api().post(`/api/public/quotations/${q.publicToken}/accept`)).status).toBe(409);
    expect((await api().get('/api/public/quotations/not-a-real-token')).status).toBe(404);
  });

  it('TC-QUO-006 editing a Sent quotation sends it back to Draft and recomputes totals', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    await as(owner.token).post(`/api/quotations/${q._id}/send`).expect(200);
    const upd = await as(owner.token).put(`/api/quotations/${q._id}`).send({ items: [{ name: 'Only', unit: 'u', quantity: 1, unitPrice: 100 }] });
    expect(upd.body).toMatchObject({ status: 'Draft', grandTotal: 100 });
  });

  it('TC-QUO-007 duplicate (new number, Draft) and cancel (then locked)', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    const dup = await as(owner.token).post(`/api/quotations/${q._id}/duplicate`);
    expect(dup.body).toMatchObject({ status: 'Draft' });
    expect(dup.body.quotationNumber).not.toBe(q.quotationNumber);
    expect(dup.body.publicToken).not.toBe(q.publicToken);
    expect((await as(owner.token).post(`/api/quotations/${q._id}/cancel`)).body.status).toBe('Cancelled');
    expect((await as(owner.token).post(`/api/quotations/${q._id}/cancel`)).status).toBe(409);
  });

  it('TC-QUO-008 PDFs (internal + public) stream application/pdf', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    const pdf = await as(owner.token).get(`/api/quotations/${q._id}/pdf`).buffer(true).parse(pdfParser);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    const pub = await api().get(`/api/public/quotations/${q.publicToken}/pdf`).buffer(true).parse(pdfParser);
    expect(pub.headers['content-disposition']).toContain(`${q.quotationNumber}.pdf`);
  });

  it('TC-QUO-009 quotations are owner/Admin-only and workspace scoped', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    const mgr = await createMember(owner, { accessLevel: 'Manager', permissions: { clients: FULL } });
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    expect((await as(mgr.token).get('/api/quotations')).status).toBe(403);
    expect((await as(admin.token).get('/api/quotations')).status).toBe(200);
    expect((await as((await createOwner()).token).get(`/api/quotations/${q._id}`)).status).toBe(404);
    expect((await as(owner.token).get('/api/quotations/not-an-id')).status).toBe(404);
  });

  it('TC-QUO-010 only an Accepted quotation converts to an invoice', async () => {
    const owner = await createOwner();
    const q = await draft(owner.token);
    expect((await as(owner.token).post(`/api/quotations/${q._id}/create-invoice`).send({ dueDate: '2030-01-01' })).status).toBe(409);
    await as(owner.token).post(`/api/quotations/${q._id}/send`);
    await api().post(`/api/public/quotations/${q.publicToken}/accept`).expect(200);
    expect((await as(owner.token).post(`/api/quotations/${q._id}/create-invoice`).send({})).status).toBe(400);
    const inv = await as(owner.token).post(`/api/quotations/${q._id}/create-invoice`).send({ dueDate: '2030-01-01' });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ status: 'Draft', grandTotal: 112100, amountPaid: 0, amountDue: 112100 });
  });
});

describe('Invoices & payments (/api/invoices)', () => {
  async function sentInvoice(token: string, grand = 1000) {
    const c = await client(token);
    const inv = await as(token).post('/api/invoices').send({
      clientId: c._id, dueDate: '2030-01-31', billingAddress: '1 Main St, Mumbai',
      items: [{ name: 'Consulting', unit: 'hr', quantity: 1, unitPrice: grand }],
    });
    expect(inv.status).toBe(201);
    await as(token).post(`/api/invoices/${inv.body._id}/send`).expect(200);
    return inv.body;
  }
  const pay = (token: string, id: string, amount: number, method = 'UPI') =>
    as(token).post(`/api/invoices/${id}/payment`).send({ amount, paymentMethod: method, referenceNumber: 'UTR123' });

  it('TC-INV-001 @smoke create → send → partial payment → full payment → Paid', async () => {
    const owner = await createOwner();
    const inv = await sentInvoice(owner.token);
    expect(inv.invoiceNumber).toMatch(/^INV-/);
    const p1 = await pay(owner.token, inv._id, 400);
    expect(p1.status).toBe(201);
    expect(p1.body.invoice).toMatchObject({ status: 'Partially Paid', amountPaid: 400, amountDue: 600 });
    const p2 = await pay(owner.token, inv._id, 600, 'Bank Transfer');
    expect(p2.body.invoice).toMatchObject({ status: 'Paid', amountPaid: 1000, amountDue: 0 });
    expect((await as(owner.token).get(`/api/invoices/${inv._id}/payments`)).body).toHaveLength(2);
  });

  it('TC-INV-002 payment validation: positive, valid method, not above balance, not on Draft', async () => {
    const owner = await createOwner();
    const inv = await sentInvoice(owner.token);
    expect((await pay(owner.token, inv._id, 0)).status).toBe(400);
    expect((await pay(owner.token, inv._id, 10, 'Bitcoin')).status).toBe(400);
    const over = await pay(owner.token, inv._id, 1000.5);
    expect(over.status).toBe(400);
    expect(over.body.message).toBe('Payment cannot exceed the outstanding balance of 1000.00');
    const draftInv = (await as(owner.token).post('/api/invoices').send({ clientId: (await Invoice.findById(inv._id))!.clientId.toString(), dueDate: '2030-01-01', billingAddress: 'x', items: [{ name: 'A', unit: 'u', quantity: 1, unitPrice: 5 }] })).body;
    expect((await pay(owner.token, draftInv._id, 1)).status).toBe(409);
  });

  it('TC-INV-003 voiding a payment rolls the invoice back', async () => {
    const owner = await createOwner();
    const inv = await sentInvoice(owner.token);
    const p = (await pay(owner.token, inv._id, 1000)).body.payment;
    const v = await as(owner.token).post(`/api/invoices/${inv._id}/payments/${p._id}/void`).send({ reason: 'Bounced' });
    expect(v.status).toBe(200);
    const after = (await as(owner.token).get(`/api/invoices/${inv._id}`)).body;
    expect(after).toMatchObject({ amountPaid: 0, amountDue: 1000, status: 'Sent' });
    expect((await as(owner.token).post(`/api/invoices/${inv._id}/payments/${p._id}/void`).send({})).status).toBe(409);
  });

  it('TC-INV-004 only Draft invoices can be edited; cancel blocked once paid (void instead)', async () => {
    const owner = await createOwner();
    const inv = await sentInvoice(owner.token);
    expect((await as(owner.token).put(`/api/invoices/${inv._id}`).send({ notes: 'x' })).status).toBe(409);
    await pay(owner.token, inv._id, 100);
    expect((await as(owner.token).post(`/api/invoices/${inv._id}/cancel`)).status).toBe(409);
    expect((await as(owner.token).post(`/api/invoices/${inv._id}/void`)).body.status).toBe('Void');
    expect((await as(owner.token).post(`/api/invoices/${inv._id}/void`)).status).toBe(409);
    expect((await pay(owner.token, inv._id, 1)).status).toBe(409);
  });

  it.each([
    [{ clientId: 'x' }, 'A valid client is required'],
    [{ dueDate: 'later' }, 'A valid due date is required'],
    [{ billingAddress: ' ' }, 'Billing address is required'],
    [{ items: [] }, 'At least one line item is required'],
  ])('TC-INV-005 create validation %j', async (o, message) => {
    const owner = await createOwner();
    const c = await client(owner.token);
    const res = await as(owner.token).post('/api/invoices').send({ clientId: c._id, dueDate: '2030-01-01', billingAddress: 'x', items: [{ name: 'A', unit: 'u', quantity: 1, unitPrice: 5 }], ...o });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it('TC-INV-006 public invoice link marks Viewed and serves a PDF; internal PDF works too', async () => {
    const owner = await createOwner();
    const inv = await sentInvoice(owner.token);
    const pub = await api().get(`/api/public/invoices/${inv.publicToken}`);
    expect(pub.status).toBe(200);
    expect(pub.body.status ?? pub.body.invoice?.status).toBe('Viewed');
    const pdf = await api().get(`/api/public/invoices/${inv.publicToken}/pdf`).buffer(true).parse(pdfParser);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const internal = await as(owner.token).get(`/api/invoices/${inv._id}/pdf`).buffer(true).parse(pdfParser);
    expect((internal.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await api().get('/api/public/invoices/bogus')).status).toBe(404);
  });

  it('TC-INV-007 list filters by status; invoices are owner/Admin only and isolated', async () => {
    const owner = await createOwner();
    const inv = await sentInvoice(owner.token);
    expect((await as(owner.token).get('/api/invoices?status=Sent')).status).toBe(200);
    const m = await createMember(owner, { accessLevel: 'Manager' });
    expect((await as(m.token).get('/api/invoices')).status).toBe(403);
    const stranger = await createOwner();
    expect((await as(stranger.token).get(`/api/invoices/${inv._id}`)).status).toBe(404);
    expect((await pay(stranger.token, inv._id, 1)).status).toBe(404);
  });
});

describe('Invoices — drafts', () => {
  it('TC-INV-030 @regression a draft can be edited (items recomputed); a sent invoice is locked', async () => {
    const owner = await createOwner();
    const c = await client(owner.token);
    const inv = await as(owner.token).post('/api/invoices').send({ clientId: c._id, dueDate: '2030-01-31', billingAddress: '1 Main St, Mumbai', items: [{ name: 'Consulting', unit: 'hr', quantity: 2, unitPrice: 1000 }] });
    expect(inv.status).toBe(201);
    const ed = await as(owner.token).put(`/api/invoices/${inv.body._id}`).send({ dueDate: '2030-02-28', notes: 'Net 30', items: [{ name: 'Consulting', unit: 'hr', quantity: 3, unitPrice: 1000, taxRate: 18 }] });
    expect(ed.status).toBe(200);
    expect(JSON.stringify(ed.body)).toMatch(/3540|3000/);
    expect((await as(owner.token).put(`/api/invoices/${inv.body._id}`).send({ items: [] })).status).toBe(400);
    await as(owner.token).post(`/api/invoices/${inv.body._id}/send`).expect(200);
    expect((await as(owner.token).put(`/api/invoices/${inv.body._id}`).send({ notes: 'late edit' })).status).toBe(409);
  });
});
