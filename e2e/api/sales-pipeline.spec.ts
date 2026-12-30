import { test, expect } from '../support/fixtures';
import { leadPayload } from '../../tests/helpers/data';

test.describe('Sales pipeline: lead → deal → client → quotation → invoice → payment', () => {
  test('TC-SALES-E2E-001 @smoke full revenue journey', async ({ owner, anon }) => {
    // 1. Lead
    const lead = (await (await owner.api.post('/api/leads', leadPayload({ company: 'Journey Corp' }))).json()).lead;
    expect(lead.status).toBe('Not Contacted');

    // 2. Convert to deal and move through the pipeline
    const convert = await owner.api.post(`/api/leads/${lead._id}/convert`);
    expect(convert.status()).toBe(200);
    const deal = (await convert.json()).deal;
    expect((await owner.api.patch(`/api/deals/${deal._id}/move-stage`, { stage: 'prop' })).status()).toBe(200);

    // 3. Won → "Convert to client" (prefill from the deal, then create)
    expect((await owner.api.patch(`/api/deals/${deal._id}/outcome/won`)).status()).toBe(200);
    const prefill = await (await owner.api.get(`/api/deals/${deal._id}/client-prefill`)).json();
    expect(prefill).toMatchObject({ alreadyConverted: false, prefill: { companyName: 'Journey Corp' } });
    const created = await owner.api.post('/api/clients', { ...prefill.prefill, sourceDealId: deal._id });
    expect(created.status(), await created.text()).toBe(201);
    const client = (await created.json()).client;
    expect(client.sourceLeadId).toBe(lead._id);

    // 4. Catalog + quotation
    const cat = await (await owner.api.post('/api/catalog/categories', { name: 'Services' })).json();
    const svc = await (await owner.api.post('/api/catalog/services', { name: 'Implementation', categoryId: cat._id, unit: 'project', basePrice: 100000, taxRatePercent: 18 })).json();
    const quote = await (await owner.api.post('/api/quotations', {
      clientId: client._id, validUntil: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      items: [{ serviceId: svc._id, quantity: 1 }],
    })).json();
    expect(quote.grandTotal).toBe(118000);
    expect((await owner.api.post(`/api/quotations/${quote._id}/send`)).status()).toBe(200);

    // 5. Client opens the public link and signs
    expect((await (await anon.get(`/api/public/quotations/${quote.publicToken}`)).json()).status).toBe('Viewed');
    const signed = await anon.post(`/api/public/quotations/${quote.publicToken}/sign`, { signerName: 'Client CFO', signerEmail: 'cfo@journey.test' });
    expect((await signed.json()).status).toBe('Accepted');

    // 6. Invoice from quotation, send, collect payment in two parts
    const inv = await (await owner.api.post(`/api/quotations/${quote._id}/create-invoice`, { dueDate: new Date(Date.now() + 30 * 86_400_000).toISOString() })).json();
    expect(inv).toMatchObject({ status: 'Draft', amountDue: 118000 });
    expect((await owner.api.post(`/api/invoices/${inv._id}/send`)).status()).toBe(200);
    const partial = await (await owner.api.post(`/api/invoices/${inv._id}/payment`, { amount: 18000, paymentMethod: 'UPI' })).json();
    expect(partial.invoice.status).toBe('Partially Paid');
    const full = await (await owner.api.post(`/api/invoices/${inv._id}/payment`, { amount: 100000, paymentMethod: 'Bank Transfer' })).json();
    expect(full.invoice).toMatchObject({ status: 'Paid', amountDue: 0 });

    // 7. PDF is downloadable by the client
    const pdf = await anon.get(`/api/public/invoices/${inv.publicToken}/pdf`);
    expect(pdf.headers()['content-type']).toBe('application/pdf');
    expect((await pdf.body()).subarray(0, 5).toString()).toBe('%PDF-');
  });

  test('TC-SALES-E2E-002 @regression a member only sees the leads assigned to them', async ({ owner, member }) => {
    await owner.api.post('/api/leads', leadPayload({ name: 'Owner Only' }));
    await owner.api.post('/api/leads', leadPayload({ name: 'For Member', assignedToId: member.id, assignedToModel: 'TeamMember' }));
    const list = await (await member.api.get('/api/leads')).json();
    expect(list.leads.map((l: any) => l.name)).toEqual(['For Member']);
  });

  test('TC-SALES-E2E-003 @regression global search spans modules', async ({ owner }) => {
    await owner.api.post('/api/leads', leadPayload({ name: 'Quasar Lead', company: 'Quasar' }));
    await owner.api.post('/api/clients', { companyName: 'Quasar Holdings' });
    const res = await (await owner.api.get('/api/search', { q: 'quasar' })).json();
    expect(res.byType.filter((t: any) => t.count > 0).map((t: any) => t.type).sort()).toEqual(['client', 'lead']);
  });
});
