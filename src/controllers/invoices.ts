import { withTaxWriteLock } from '../services/finance/taxWriteLock';
import { getFinanceSettings } from '../services/finance/configuration';
import { normalizeTaxCountry } from '../services/finance/countries';
import { getEngineSettings, invoiceTaxOptions, previewInvoiceTax as previewTaxForInvoice } from '../services/finance/tax/store';
import { TRANSACTION_TYPES } from '../services/finance/tax';
import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import Invoice, { INVOICE_STATUSES, IInvoiceItem } from '../models/Invoice';
import {
  FinanceError, financeActor, financeId, invalidateInvoice, listInvoicePayments,
  postInvoicePayment, validateInvoiceTotal, voidInvoiceReceipt,
} from '../services/finance/ledger';
import Quotation from '../models/Quotation';
import CatalogService from '../models/CatalogService';
import Client from '../models/Client';
import User from '../models/User';
import { invoiceEmailDelivery, invoiceEmailStatuses, queueInvoiceEmail } from '../services/finance/invoiceEmail';
import { financeCalendar, financeToday } from '../services/finance/dates';
import { computeLine, computeDocumentTotals, DiscountType } from '../utils/quotationMath';
import { streamCommercialDocumentPdf, PdfCompanyInfo, PdfClientInfo } from '../utils/pdfDocument';

// ─── Helpers ────────────────────────────────────────────────────────────────

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember'; name?: string } {
  const accountType = (req as any).accountType;
  return {
    id: (req as any).userId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
    name: (req as any).userName,
  };
}

function workspaceOf(req: Request) {
  return (req as any).workspaceId ?? (req as any).userId;
}

function isValidId(id: any): boolean {
  return typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);
}

function newPublicToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

const LOCKED_STATUSES = ['Cancelled', 'Void'];

async function generateInvoiceNumber(workspaceId: any): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `INV-${year}-`;

  for (let attempt = 0; attempt < 5; attempt++) {
    const count = await Invoice.countDocuments({ workspaceId, invoiceNumber: { $regex: `^${prefix}` } });
    const seq = String(count + 1 + attempt).padStart(4, '0');
    const candidate = `${prefix}${seq}`;
    const exists = await Invoice.exists({ workspaceId, invoiceNumber: candidate });
    if (!exists) return candidate;
  }
  return `${prefix}${Date.now().toString().slice(-6)}`;
}

function auditEntry(action: string, actor?: { name?: string }, meta?: Record<string, any>) {
  return { at: new Date(), action, actor: actor?.name ?? 'System', meta };
}

interface LineItemPayload {
  serviceId?: string;
  name?: string;
  description?: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  discountType?: DiscountType;
  discountValue?: number;
  taxRatePercent?: number;
}

/** Same shape/behaviour as quotations.ts buildItems() — kept as its own
 * copy (rather than a shared import) because Quotation and Invoice items
 * are structurally identical but intentionally separate types; duplicating
 * ~30 lines here avoids a forced coupling between the two controllers. */
async function buildItems(
  workspaceId: any,
  rawItems: LineItemPayload[]
): Promise<{ items: IInvoiceItem[]; errors: string[] }> {
  const errors: string[] = [];
  const items: IInvoiceItem[] = [];

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { items, errors: ['At least one line item is required'] };
  }

  const serviceIds = rawItems.map((r) => r.serviceId).filter((id): id is string => !!id && isValidId(id));
  const services = serviceIds.length
    ? await CatalogService.find({ _id: { $in: serviceIds }, workspaceId }).lean()
    : [];
  const serviceById = new Map(services.map((s) => [String(s._id), s]));

  rawItems.forEach((raw, idx) => {
    let name = raw.name?.trim();
    let unit = raw.unit?.trim();
    let description = raw.description?.trim();
    let unitPrice = raw.unitPrice;
    let taxRatePercent = raw.taxRatePercent;
    let discountType: DiscountType = raw.discountType ?? 'percentage';
    let discountValue = raw.discountValue ?? 0;
    let serviceId: mongoose.Types.ObjectId | undefined;

    if (raw.serviceId) {
      const svc = serviceById.get(raw.serviceId);
      if (!svc) { errors.push(`Line ${idx + 1}: service not found in your catalog`); return; }
      serviceId = svc._id;
      name = name ?? svc.name;
      description = description ?? svc.description;
      unit = unit ?? svc.unit;
      unitPrice = unitPrice ?? svc.basePrice;
      taxRatePercent = taxRatePercent ?? svc.taxRatePercent;
      if (raw.discountType === undefined) discountType = svc.discountType;
      if (raw.discountValue === undefined) discountValue = svc.discountValue;
    }

    if (!name) { errors.push(`Line ${idx + 1}: name is required`); return; }
    if (!unit) { errors.push(`Line ${idx + 1}: unit is required`); return; }
    if (unitPrice === undefined || unitPrice === null) { errors.push(`Line ${idx + 1}: unit price is required`); return; }
    if (!raw.quantity || raw.quantity <= 0) { errors.push(`Line ${idx + 1}: quantity must be greater than zero`); return; }

    try {
      const computed = computeLine({
        quantity: Number(raw.quantity),
        unitPrice: Number(unitPrice),
        discountType,
        discountValue: Number(discountValue ?? 0),
        taxRatePercent: Number(taxRatePercent ?? 0),
      });
      items.push({
        serviceId, name: name!, description, quantity: Number(raw.quantity), unit: unit!,
        unitPrice: Number(unitPrice), discountType, discountValue: Number(discountValue ?? 0),
        taxRatePercent: Number(taxRatePercent ?? 0), ...computed,
      });
    } catch (err: any) {
      errors.push(`Line ${idx + 1}: ${err.message}`);
    }
  });

  return { items, errors };
}

function billingTaxFields(country: unknown, region: unknown) {
  if (country !== undefined && (typeof country !== 'string' || country.length > 80 || (country.trim() && !normalizeTaxCountry(country)))) {
    throw new FinanceError(400, 'TAX_COUNTRY_INVALID', 'Enter a recognized billing country or country code.');
  }
  if (region !== undefined && (typeof region !== 'string' || region.length > 80)) {
    throw new FinanceError(400, 'TAX_REGION_INVALID', 'Enter a billing region up to 80 characters.');
  }
  return { billingCountry: normalizeTaxCountry(String(country ?? '')), billingRegion: String(region ?? '').trim() };
}


/** Validates the tax-engine inputs that are not part of the billing address. Returns undefined when nothing is set. */
function parseTaxContext(input: unknown) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw new FinanceError(400, 'TAX_CONTEXT_INVALID', 'Tax details are invalid.');
  const c = input as Record<string, unknown>;
  const out: Record<string, string> = {};
  if (c.taxType !== undefined && c.taxType !== '') {
    if (typeof c.taxType !== 'string' || !/^[A-Z][A-Z0-9_]{1,23}$/.test(c.taxType)) {
      throw new FinanceError(400, 'TAX_CONTEXT_INVALID', 'Choose a valid tax type.');
    }
    out.taxType = c.taxType;
  }
  if (c.taxMode !== undefined) {
    if ((c.taxMode !== 'none' && c.taxMode !== 'manual') || out.taxType) {
      throw new FinanceError(400, 'TAX_CONTEXT_INVALID', 'Choose either a tax type or an invoice without managed tax.');
    }
    out.taxMode = c.taxMode;
  }
  if (c.transactionType) {
    if (!(TRANSACTION_TYPES as readonly string[]).includes(String(c.transactionType))) throw new FinanceError(400, 'TAX_CONTEXT_INVALID', 'Choose a supported transaction type.');
    out.transactionType = String(c.transactionType);
  }
  if (c.shipToCountry) {
    const country = typeof c.shipToCountry === 'string' ? normalizeTaxCountry(c.shipToCountry) : '';
    if (!country) throw new FinanceError(400, 'TAX_COUNTRY_INVALID', 'Enter a recognized ship-to country or country code.');
    out.shipToCountry = country;
  }
  if (c.shipToRegion) {
    if (typeof c.shipToRegion !== 'string' || c.shipToRegion.length > 80) throw new FinanceError(400, 'TAX_REGION_INVALID', 'Enter a ship-to region up to 80 characters.');
    out.shipToRegion = c.shipToRegion.trim();
  }
  if (c.priceBasis) {
    if (c.priceBasis !== 'exclusive' && c.priceBasis !== 'inclusive') throw new FinanceError(400, 'TAX_CONTEXT_INVALID', 'Prices are either tax-exclusive or tax-inclusive.');
    out.priceBasis = c.priceBasis;
  }
  if (c.exemptionId) {
    if (typeof c.exemptionId !== 'string' || !/^[a-fA-F0-9]{24}$/.test(c.exemptionId)) throw new FinanceError(400, 'TAX_CONTEXT_INVALID', 'Choose a valid exemption certificate.');
    out.exemptionId = c.exemptionId;
  }
  return out;
}

function applyTotals(doc: { items: IInvoiceItem[] }) {
  return computeDocumentTotals(doc.items);
}

function removeInvoiceTax(items: IInvoiceItem[]) {
  return items.map(item => {
    const taxRatePercent = 0;
    return { ...item, taxRatePercent, ...computeLine({ ...item, taxRatePercent }) };
  });
}

async function newInvoiceTaxContext(workspaceId: string, input: unknown, defaultMode: 'none' | 'manual' = 'none') {
  const context = parseTaxContext(input);
  if (context?.taxType || context?.taxMode || !(await getEngineSettings(workspaceId)).enabled) return context;
  return { ...context, taxMode: defaultMode };
}

async function resolveCompanyInfo(workspaceId: any): Promise<PdfCompanyInfo> {
  const user = await User.findById(workspaceId).select('company business name').lean();
  const addressParts = [user?.business?.address, user?.business?.city, user?.business?.state, user?.business?.zip].filter(Boolean);
  return {
    name: user?.company?.name || user?.name || 'Your Company',
    address: addressParts.join(', ') || undefined,
    gstin: user?.business?.taxId,
  };
}

function resolveClientInfo(client: any): PdfClientInfo {
  return {
    name: client?.companyName || 'Client',
    contactName: client?.contactName,
    email: client?.contactEmail,
  };
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

export async function createInvoice(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const {
      clientId, invoiceDate, dueDate, billingAddress, billingCountry, billingRegion, gstin,
      currency, paymentTerms, notes, terms, items: rawItems, taxContext,
    } = req.body;

    if (!isValidId(clientId)) return res.status(400).json({ message: 'A valid client is required' });
    const client = await Client.findOne({ _id: clientId, workspaceId, isDeleted: false });
    if (!client) return res.status(400).json({ message: 'Client not found in your workspace' });

    if (!dueDate || Number.isNaN(new Date(dueDate).getTime())) {
      return res.status(400).json({ message: 'A valid due date is required' });
    }
    if (!billingAddress || !String(billingAddress).trim()) {
      return res.status(400).json({ message: 'Billing address is required' });
    }

    const built = await buildItems(workspaceId, rawItems);
    if (built.errors.length) return res.status(400).json({ message: built.errors[0], errors: built.errors });

    const taxContextValue = await newInvoiceTaxContext(workspaceId, taxContext);
    const items = taxContextValue?.taxMode === 'none' ? removeInvoiceTax(built.items) : built.items;
    const totals = applyTotals({ items });
    const defaults = await getFinanceSettings(workspaceId);
    const invoiceCurrency = currency || defaults.defaultCurrency || 'INR';
    validateInvoiceTotal(totals.grandTotal, invoiceCurrency);
    const taxAddress = billingTaxFields(billingCountry, billingRegion);
    const issuedOn = invoiceDate ? new Date(invoiceDate) : new Date();
    if (Number.isNaN(+issuedOn)) return res.status(400).json({ message: 'A valid invoice date is required' });
    await previewTaxForInvoice(workspaceId, {
      clientId, invoiceDate: issuedOn, currency: invoiceCurrency, items, ...taxAddress,
      taxContext: taxContextValue, gstin: gstin?.trim(),
    });
    const actor = currentActor(req);
    const invoiceNumber = await generateInvoiceNumber(workspaceId);

    const invoice = await Invoice.create({
      workspaceId,
      invoiceNumber,
      clientId,
      invoiceDate: issuedOn,
      dueDate: new Date(dueDate),
      billingAddress: String(billingAddress).trim(),
      ...taxAddress,
      ...(taxContextValue ? { taxContext: taxContextValue } : {}),
      gstin: gstin?.trim(),
      currency: invoiceCurrency,
      paymentTerms: paymentTerms ?? (defaults.invoiceTerms || undefined), notes, terms,
      items,
      ...totals,
      amountPaid: 0,
      amountDue: totals.grandTotal,
      publicToken: newPublicToken(),
      createdBy: actor.id,
      createdByModel: actor.model,
      auditTrail: [auditEntry('created', actor)],
    });

    return res.status(201).json(invoice);
  } catch (err: any) {
    if (err instanceof FinanceError) return financeResponseError(res, err);
    if (err?.code === 11000) return res.status(409).json({ message: 'Invoice number collision — please retry' });
    return res.status(500).json({ message: err.message });
  }
}

/**
 * POST /api/quotations/:id/create-invoice (spec §27 API expectations,
 * mounted from routes/quotations.ts). Only available for an Accepted
 * quotation. Copies client, line items (already-snapshotted values — no
 * re-computation by default), currency, and terms. Selecting No tax
 * explicitly removes tax from the new invoice.
 * dueDate/billingAddress/gstin are invoice-specific fields the quotation
 * doesn't carry, so they come from the request body.
 *
 * Design note: quotationId is NOT unique on Invoice (spec §12 "One
 * quotation may potentially produce multiple invoices" — partial/milestone
 * billing), so this can be called more than once for the same quotation.
 */
export async function createInvoiceFromQuotation(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params; // quotation id
    if (!isValidId(id)) return res.status(404).json({ message: 'Quotation not found' });

    const quotation = await Quotation.findOne({ _id: id, workspaceId });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });
    if (quotation.status !== 'Accepted') {
      return res.status(409).json({ message: 'Only an Accepted quotation can be converted to an invoice' });
    }

    const { dueDate, billingAddress, billingCountry, billingRegion, gstin, taxContext } = req.body;
    if (!dueDate || Number.isNaN(new Date(dueDate).getTime())) {
      return res.status(400).json({ message: 'A valid due date is required' });
    }

    const client = await Client.findOne({ _id: quotation.clientId, workspaceId });
    const resolvedBillingAddress = billingAddress?.trim() || client?.companyName || 'N/A';
    const taxAddress = billingTaxFields(billingCountry ?? client?.address?.country, billingRegion ?? client?.address?.state);
    const taxContextValue = await newInvoiceTaxContext(workspaceId, taxContext, quotation.totalTax > 0 ? 'manual' : 'none');
    const invoiceDate = new Date();
    const quoted = quotation.toObject();
    const items = taxContextValue?.taxMode === 'none' && quotation.totalTax > 0
      ? removeInvoiceTax(quoted.items) : quoted.items;
    const totals = items === quoted.items ? {
      subtotal: quoted.subtotal, totalDiscount: quoted.totalDiscount, taxableAmount: quoted.taxableAmount,
      totalTax: quoted.totalTax, grandTotal: quoted.grandTotal,
    } : applyTotals({ items });
    await previewTaxForInvoice(workspaceId, {
      clientId: quotation.clientId, invoiceDate, currency: quotation.currency, items,
      ...taxAddress, taxContext: taxContextValue, gstin: gstin?.trim(),
    });

    const actor = currentActor(req);
    const invoiceNumber = await generateInvoiceNumber(workspaceId);

    validateInvoiceTotal(totals.grandTotal, quotation.currency);
    const invoice = await Invoice.create({
      workspaceId,
      invoiceNumber,
      clientId: quotation.clientId,
      invoiceDate,
      dueDate: new Date(dueDate),
      quotationId: quotation._id,
      quotationNumber: quotation.quotationNumber,
      billingAddress: resolvedBillingAddress,
      ...taxAddress,
      ...(taxContextValue ? { taxContext: taxContextValue } : {}),
      gstin: gstin?.trim(),
      currency: quotation.currency,
      paymentTerms: quotation.paymentTerms,
      notes: quotation.notes,
      terms: quotation.terms,
      items,
      ...totals,
      amountPaid: 0,
      amountDue: totals.grandTotal,
      publicToken: newPublicToken(),
      createdBy: actor.id,
      createdByModel: actor.model,
      auditTrail: [auditEntry('created', actor, { fromQuotation: quotation.quotationNumber })],
    });

    quotation.lastInvoiceId = invoice._id;
    quotation.auditTrail.push(auditEntry('invoice_created', actor, { invoiceNumber }));
    await quotation.save();

    return res.status(201).json(invoice);
  } catch (err: any) {
    if (err instanceof FinanceError) return financeResponseError(res, err);
    if (err?.code === 11000) return res.status(409).json({ message: 'Invoice number collision — please retry' });
    return res.status(500).json({ message: err.message });
  }
}

export async function listInvoices(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const {
      status, clientId, quotationNumber, search,
      page = '1', limit = '25', sortBy = 'createdAt', sortDir = 'desc',
    } = req.query as Record<string, string>;

    await autoOverdueForWorkspace(workspaceId);

    const filter: Record<string, any> = { workspaceId };
    if (status && INVOICE_STATUSES.includes(status as any)) filter.status = status;
    if (clientId && isValidId(clientId)) filter.clientId = clientId;
    if (quotationNumber) filter.quotationNumber = { $regex: String(quotationNumber).trim(), $options: 'i' };
    if (search) filter.invoiceNumber = { $regex: String(search).trim(), $options: 'i' };

    const sortField = ['invoiceNumber', 'grandTotal', 'dueDate', 'createdAt'].includes(sortBy) ? sortBy : 'createdAt';
    const sort: Record<string, 1 | -1> = { [sortField]: sortDir === 'asc' ? 1 : -1 };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));

    const [invoices, total] = await Promise.all([
      Invoice.find(filter)
        .populate('clientId', 'companyName contactName contactEmail')
        .sort(sort)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      Invoice.countDocuments(filter),
    ]);

    return res.json({
      invoices,
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
    });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function getInvoice(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Invoice not found' });

    const { today: paymentToday, timeZone: financeTimezone } = await financeCalendar(workspaceId);
    await autoOverdueForWorkspace(workspaceId, paymentToday);

    const invoice = await Invoice.findOne({ _id: id, workspaceId })
      .select('+financeEntries')
      .populate('clientId', 'companyName contactName contactEmail')
      .populate('items.serviceId', 'name sku');
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });

    const { financeEntries, ...view } = invoice.toObject();
    const [payments, invoiceEmail, settings] = await Promise.all([
      listInvoicePayments({ ...view, financeEntries }), invoiceEmailDelivery(view), getFinanceSettings(workspaceId),
    ]);
    return res.json({ ...view, payments, paymentToday, financeTimezone, invoiceEmail: invoiceEmail || null,
      paymentSettings: {
        defaultMethod: settings.defaultPaymentMethod, requireReference: settings.requirePaymentReference,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

/** Draft-only edits — once Sent (or any payment recorded), the financial
 * facts are locked; the invoice must be Cancelled/Voided and a new one
 * created instead (spec has no invoice-versioning concept, unlike Quotation). */
export async function updateInvoice(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Invoice not found' });

    const invoice = await Invoice.findOne({ _id: id, workspaceId });
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    if (invoice.status !== 'Draft') {
      return res.status(409).json({ message: 'Only a Draft invoice can be edited' });
    }

    const {
      clientId, invoiceDate, dueDate, billingAddress, billingCountry, billingRegion, gstin, currency,
      paymentTerms, notes, terms, items: rawItems, taxContext,
    } = req.body;

    if (clientId !== undefined) {
      if (!isValidId(clientId)) return res.status(400).json({ message: 'A valid client is required' });
      const client = await Client.findOne({ _id: clientId, workspaceId, isDeleted: false });
      if (!client) return res.status(400).json({ message: 'Client not found in your workspace' });
      invoice.clientId = clientId;
    }
    if (invoiceDate !== undefined) invoice.invoiceDate = new Date(invoiceDate);
    if (dueDate !== undefined) {
      if (Number.isNaN(new Date(dueDate).getTime())) return res.status(400).json({ message: 'Invalid due date' });
      invoice.dueDate = new Date(dueDate);
    }
    if (billingAddress !== undefined) invoice.billingAddress = String(billingAddress).trim();
    if (billingCountry !== undefined || billingRegion !== undefined) {
      Object.assign(invoice, billingTaxFields(billingCountry ?? invoice.billingCountry, billingRegion ?? invoice.billingRegion));
    } else if (invoice.isModified('billingAddress') || invoice.isModified('clientId')) {
      invoice.billingCountry = undefined;
      invoice.billingRegion = undefined;
    }
    if (taxContext !== undefined) invoice.taxContext = (taxContext === null ? undefined : parseTaxContext(taxContext)) as typeof invoice.taxContext;
    if (gstin !== undefined) invoice.gstin = gstin?.trim();
    if (currency !== undefined) invoice.currency = currency;
    if (paymentTerms !== undefined) invoice.paymentTerms = paymentTerms;
    if (notes !== undefined) invoice.notes = notes;
    if (terms !== undefined) invoice.terms = terms;

    if (rawItems !== undefined) {
      const { items, errors } = await buildItems(workspaceId, rawItems);
      if (errors.length) return res.status(400).json({ message: errors[0], errors });
      invoice.items = items;
    }

    if (rawItems !== undefined || invoice.taxContext?.taxMode === 'none') {
      if (invoice.taxContext?.taxMode === 'none') invoice.items = removeInvoiceTax(invoice.toObject().items);
      const totals = applyTotals({ items: invoice.items });
      Object.assign(invoice, totals);
      invoice.amountDue = totals.grandTotal - invoice.amountPaid;
    }

    validateInvoiceTotal(invoice.grandTotal, invoice.currency);
    await invoice.validate();
    const values = invoice.toObject();
    await previewTaxForInvoice(workspaceId, values);
    const editable = [
      'clientId', 'invoiceDate', 'dueDate', 'billingAddress', 'billingCountry', 'billingRegion', 'taxContext', 'gstin', 'currency', 'paymentTerms', 'notes', 'terms',
      'items', 'subtotal', 'totalDiscount', 'taxableAmount', 'totalTax', 'grandTotal', 'amountDue',
    ] as const;
    const changed = editable.filter(field => invoice.isModified(field));
    const set = Object.fromEntries(changed.filter(field => values[field] !== undefined).map(field => [field, values[field]]));
    const unset = Object.fromEntries(changed.filter(field => values[field] === undefined).map(field => [field, 1]));
    const updated = await Invoice.findOneAndUpdate(
      { _id: id, workspaceId, status: 'Draft', __v: invoice.__v ?? { $exists: false } },
      { $set: set, $unset: unset, $inc: { __v: 1 }, $push: { auditTrail: auditEntry('edited', currentActor(req)) } },
      { returnDocument: 'after', runValidators: true },
    ).lean();
    if (!updated) return res.status(409).json({ message: 'The invoice changed while it was being edited. Reload it and try again.' });
    return res.json(updated);
  } catch (err: any) {
    if (err instanceof FinanceError) return financeResponseError(res, err);
    return res.status(500).json({ message: err.message });
  }
}

export async function getDraftInvoiceTaxOptions(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { clientId, quotationId, invoiceDate, currency, billingCountry, billingRegion, gstin, taxContext, items: rawItems } = req.body ?? {};
    const date = quotationId ? new Date() : new Date(invoiceDate);
    if (Number.isNaN(+date)) return res.status(400).json({ message: 'Choose a valid invoice date.' });

    let draft;
    if (quotationId !== undefined) {
      const quotation = isValidId(quotationId)
        ? await Quotation.findOne({ _id: quotationId, workspaceId, status: 'Accepted' }).select('clientId currency items').lean()
        : null;
      if (!quotation) return res.status(404).json({ message: 'Accepted quotation not found.' });
      draft = { clientId: quotation.clientId, currency: quotation.currency, items: quotation.items };
    } else {
      if (!isValidId(clientId) || !await Client.exists({ _id: clientId, workspaceId, isDeleted: false })) {
        return res.status(400).json({ message: 'Choose a client in your workspace.' });
      }
      const { items, errors } = await buildItems(workspaceId, rawItems);
      if (errors.length) return res.status(400).json({ message: errors[0] });
      draft = { clientId, currency, items };
    }
    const invoice = {
      ...draft, invoiceDate: date, ...billingTaxFields(billingCountry, billingRegion),
      gstin: typeof gstin === 'string' ? gstin.trim() : undefined, taxContext: parseTaxContext(taxContext),
    };
    return res.json(await invoiceTaxOptions(workspaceId, invoice));
  } catch (error) {
    return financeResponseError(res, error);
  }
}

export async function previewInvoiceTax(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    if (!isValidId(req.params.id)) return res.status(404).json({ message: 'Invoice not found' });
    const invoice = await Invoice.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    const preview = invoice.status === 'Draft' ? await previewTaxForInvoice(workspaceId, invoice) : null;
    return res.json(preview ? { digest: preview.digest, totals: preview.totals, snapshot: preview.snapshot, items: preview.items } : null);
  } catch (error) {
    return financeResponseError(res, error);
  }
}

export async function sendInvoice(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Invoice not found' });
    let invoice = await Invoice.findOne({ _id: id, workspaceId }).lean();
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    if (invoice.status === 'Draft') {
      if (!invoice.items.length) return res.status(400).json({ message: 'Cannot send an invoice with no line items' });
      const draft = invoice;
      invoice = await withTaxWriteLock(workspaceId, async checkLease => {
        const preview = await previewTaxForInvoice(workspaceId, draft);
        if ((preview?.digest ?? null) !== (req.body?.taxDigest ?? null)) {
          throw new FinanceError(409, 'TAX_PREVIEW_STALE', 'Review the current managed tax calculation before issuing.');
        }
        const taxUpdate = preview ? {
          ...preview.totals, items: preview.items, amountDue: preview.totals.grandTotal,
          taxSnapshot: { ...preview.snapshot, digest: preview.digest },
        } : {};
        const linkedClient = await Client.findOne({ _id: draft.clientId, workspaceId })
          .select('companyName contactName contactEmail').lean();
        const issuedParties = { company: await resolveCompanyInfo(workspaceId), client: resolveClientInfo(linkedClient) };
        validateInvoiceTotal(preview?.totals.grandTotal ?? draft.grandTotal, draft.currency);
        await checkLease();
        const issued = await Invoice.findOneAndUpdate(
          { _id: id, workspaceId, status: 'Draft', __v: draft.__v ?? { $exists: false } },
          { $set: { status: 'Sent', sentAt: new Date(), issuedParties, ...taxUpdate }, $inc: { __v: 1 }, $push: { auditTrail: auditEntry('sent', currentActor(req)) } },
          { returnDocument: 'after' },
        ).lean();
        if (!issued) throw new FinanceError(409, 'INVOICE_STALE', 'The invoice changed while it was being published. Reload it and try again.');
        return issued;
      });
    } else if (!(invoiceEmailStatuses as readonly string[]).includes(invoice.status)) {
      return res.status(409).json({ message: 'This invoice is closed and cannot be emailed.' });
    }

    const invoiceEmail = await queueInvoiceEmail(invoice).catch(error => {
      console.error('[finance] invoice email could not be queued', error);
      return { status: 'failed', explanation: 'Could not queue the email. Choose Email invoice to try again.' };
    });
    return res.json({ ...invoice, invoiceEmail });
  } catch (err: any) {
    if (err instanceof FinanceError) return financeResponseError(res, err);
    return res.status(500).json({ message: err.message });
  }
}

export function financeResponseError(res: Response, error: unknown) {
  if (error instanceof FinanceError) return res.status(error.status).json({ code: error.code, message: error.message });
  console.error('[finance]', error);
  return res.status(500).json({ message: 'The finance operation could not be completed.' });
}

export async function cancelInvoice(req: Request, res: Response) {
  try {
    const id = financeId(req.params.id);
    if (!id) return res.status(404).json({ message: 'Invoice not found' });
    const result = await invalidateInvoice(req, id, 'Cancelled');
    return res.json(result.invoice);
  } catch (error) { return financeResponseError(res, error); }
}

export async function voidInvoice(req: Request, res: Response) {
  try {
    const id = financeId(req.params.id);
    if (!id) return res.status(404).json({ message: 'Invoice not found' });
    const result = await invalidateInvoice(req, id, 'Void');
    return res.json(result.invoice);
  } catch (error) { return financeResponseError(res, error); }
}

export async function recordPayment(req: Request, res: Response) {
  try {
    const id = financeId(req.params.id);
    if (!id) return res.status(404).json({ message: 'Invoice not found' });
    const settings = await getFinanceSettings(workspaceOf(req));
    const result = await postInvoicePayment(req, id, settings.requirePaymentReference);
    return res.status(result.replayed ? 200 : 201).json({ payment: result.payment, invoice: result.invoice });
  } catch (error) { return financeResponseError(res, error); }
}

export async function listPayments(req: Request, res: Response) {
  try {
    const id = financeId(req.params.id);
    if (!id) return res.status(404).json({ message: 'Invoice not found' });
    const { workspaceId } = financeActor(req);
    const invoice = await Invoice.findOne({ _id: id, workspaceId }).select('+financeEntries').lean();
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    return res.json(await listInvoicePayments(invoice));
  } catch (error) { return financeResponseError(res, error); }
}

export async function voidPayment(req: Request, res: Response) {
  try {
    const id = financeId(req.params.id);
    const paymentId = financeId(req.params.paymentId);
    if (!id || !paymentId) return res.status(404).json({ message: 'Payment not found' });
    const result = await voidInvoiceReceipt(req, id, paymentId);
    return res.json({ payment: result.payment, invoice: result.invoice });
  } catch (error) { return financeResponseError(res, error); }
}

// ─── PDF ────────────────────────────────────────────────────────────────────

export async function downloadInvoicePdf(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Invoice not found' });

    const invoice = await Invoice.findOne({ _id: id, workspaceId }).populate('clientId').lean();
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });

    await renderInvoicePdf(res, invoice, workspaceId);
  } catch (err: any) {
    if (!res.headersSent) res.status(500).json({ message: err.message });
  }
}

async function renderInvoicePdf(res: Response, invoice: any, workspaceId: any) {
  const company = invoice.issuedParties?.company ?? await resolveCompanyInfo(workspaceId);
  const client = invoice.issuedParties?.client ?? resolveClientInfo(invoice.clientId);

  const decisions: unknown = invoice.taxSnapshot?.evaluation?.lines;
  const taxWording = Array.isArray(decisions)
    ? [...new Set(decisions.flatMap(line => typeof line?.invoiceWording === 'string' && line.invoiceWording.trim()
      ? [line.invoiceWording.trim()] : []))]
    : [];

  await streamCommercialDocumentPdf(res, {
    docType: 'Invoice',
    docNumber: invoice.invoiceNumber,
    docDate: invoice.invoiceDate,
    secondaryDateLabel: 'Due Date',
    secondaryDate: invoice.dueDate,
    company: { ...company, gstin: invoice.gstin || company.gstin },
    client: { ...client, address: [invoice.billingAddress, invoice.billingRegion, invoice.billingCountry].filter(Boolean).join(', ') },
    items: invoice.items.map((i: any) => ({
      name: i.name, description: i.description, quantity: i.quantity, unit: i.unit,
      unitPrice: i.unitPrice, discountAmount: i.discountAmount, taxAmount: i.taxAmount, lineTotal: i.lineTotal,
    })),
    currency: invoice.currency,
    subtotal: invoice.subtotal,
    totalDiscount: invoice.totalDiscount,
    totalTax: invoice.totalTax,
    grandTotal: invoice.grandTotal,
    amountPaid: invoice.amountPaid,
    amountDue: invoice.amountDue,
    referenceNote: invoice.quotationNumber ? `Quotation ${invoice.quotationNumber}` : undefined,
    notes: invoice.notes,
    taxWording,
    terms: invoice.terms,
  });
}

// ─── Public (client-facing, no auth) ───────────────────────────────────────

const publishedInvoice = (token: string | string[]) => ({
  publicToken: typeof token === 'string' ? token : '',
  status: { $ne: 'Draft' as const },
  $or: [
    { status: { $in: ['Sent', 'Viewed', 'Partially Paid', 'Paid', 'Overdue'] as const } },
    { sentAt: { $type: 'date' as const } },
  ],
});

export async function getPublicInvoice(req: Request, res: Response) {
  try {
    const filter = publishedInvoice(req.params.token);
    const viewedAt = new Date();
    await Invoice.updateOne({ ...filter, status: 'Sent' },
      { $set: { status: 'Viewed', viewedAt }, $push: { auditTrail: auditEntry('viewed', { name: 'Client' }) } });
    const invoice = await Invoice.findOne(filter)
      .select('invoiceNumber invoiceDate dueDate clientId status items currency subtotal totalDiscount totalTax grandTotal amountPaid amountDue notes terms')
      .populate('clientId', 'companyName -_id').lean();
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    const { _id, items, ...publicFields } = invoice;
    return res.set('Cache-Control', 'no-store').json({
      ...publicFields,
      items: items.map(({ name, description, quantity, unit, unitPrice, lineTotal }, index) =>
        ({ _id: index, name, description, quantity, unit, unitPrice, lineTotal })),
    });
  } catch (error) { return financeResponseError(res, error); }
}

export async function downloadPublicInvoicePdf(req: Request, res: Response) {
  try {
    const invoice = await Invoice.findOne(publishedInvoice(req.params.token)).populate('clientId', 'companyName contactName contactEmail').lean();
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    res.set('Cache-Control', 'no-store');
    await renderInvoicePdf(res, invoice, invoice.workspaceId);
  } catch (error) {
    if (!res.headersSent) return financeResponseError(res, error);
  }
}

// ─── Auto-overdue (spec §10 "Overdue: Due date has passed and outstanding amount is greater than zero") ───

async function autoOverdueForWorkspace(workspaceId: any, today?: string): Promise<void> {
  await Invoice.updateMany(
    { workspaceId, status: { $in: ['Sent', 'Viewed', 'Partially Paid'] }, dueDate: { $lt: new Date(today || await financeToday(workspaceId)) }, amountDue: { $gt: 0 } },
    { $set: { status: 'Overdue' }, $push: { auditTrail: auditEntry('overdue') } }
  );
}
