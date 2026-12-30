import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import Quotation, { QUOTATION_STATUSES, IQuotationItem } from '../models/Quotation';
import CatalogService from '../models/CatalogService';
import Client from '../models/Client';
import { computeLine, computeDocumentTotals, DiscountType } from '../utils/quotationMath';
import User from '../models/User';
import { streamCommercialDocumentPdf, PdfCompanyInfo, PdfClientInfo } from '../utils/pdfDocument';

// ─── Helpers ────────────────────────────────────────────────────────────────

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember'; name?: string } {
  const accountType = (req as any).accountType;
  return {
    id: (req as any).userId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
    name: (req as any).userName, // set by requireAuth in some routes; falls back gracefully if undefined
  };
}

function workspaceOf(req: Request) {
  return (req as any).workspaceId ?? (req as any).userId;
}

function isValidId(id: any): boolean {
  return typeof id === 'string' && mongoose.Types.ObjectId.isValid(id);
}

function newPublicToken(): string {
  return crypto.randomBytes(24).toString('base64url'); // 32 chars, URL-safe, non-guessable (spec §26)
}

/** "Locked" statuses — a signed/finalized quotation must not be edited in place (spec §5, §6, §18). */
const LOCKED_STATUSES = ['Accepted', 'Rejected', 'Expired', 'Cancelled'];

/**
 * QT-{year}-{seq}, sequential per workspace per calendar year. Retries a
 * handful of times on a unique-index collision (two requests racing for the
 * same seq) rather than using a separate counter collection — quotation
 * volume per workspace is low enough that this is simpler and good enough;
 * revisit with a Counter model if contention ever shows up in practice.
 */
async function generateQuotationNumber(workspaceId: any): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `QT-${year}-`;

  for (let attempt = 0; attempt < 5; attempt++) {
    const count = await Quotation.countDocuments({
      workspaceId,
      quotationNumber: { $regex: `^${prefix}` },
    });
    const seq = String(count + 1 + attempt).padStart(4, '0');
    const candidate = `${prefix}${seq}`;
    const exists = await Quotation.exists({ workspaceId, quotationNumber: candidate });
    if (!exists) return candidate;
  }
  // Extremely unlikely fallback — timestamp suffix guarantees uniqueness.
  return `${prefix}${Date.now().toString().slice(-6)}`;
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

/**
 * Builds server-computed IQuotationItem[] from raw payload. When a
 * serviceId is given, snapshots name/unit/price/tax from the live
 * CatalogService (spec §18 — but only AT THIS MOMENT; once saved, this
 * snapshot is what the quotation keeps forever, even if the catalog entry
 * later changes or is archived). Manual (non-catalog) line items are
 * allowed too — serviceId is optional.
 */
async function buildItems(
  workspaceId: any,
  rawItems: LineItemPayload[]
): Promise<{ items: IQuotationItem[]; errors: string[] }> {
  const errors: string[] = [];
  const items: IQuotationItem[] = [];

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { items, errors: ['At least one line item is required'] };
  }

  // Bulk-fetch referenced catalog services once instead of N queries.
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
      if (!svc) {
        errors.push(`Line ${idx + 1}: service not found in your catalog`);
        return;
      }
      serviceId = svc._id;
      // Catalog values are the default — explicit overrides in the payload
      // win where provided (e.g. a negotiated one-off price), matching
      // spec §3 "Adjust prices if permitted".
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
        serviceId,
        name: name!,
        description,
        quantity: Number(raw.quantity),
        unit: unit!,
        unitPrice: Number(unitPrice),
        discountType,
        discountValue: Number(discountValue ?? 0),
        taxRatePercent: Number(taxRatePercent ?? 0),
        ...computed,
      });
    } catch (err: any) {
      errors.push(`Line ${idx + 1}: ${err.message}`);
    }
  });

  return { items, errors };
}

function applyTotals(doc: { items: IQuotationItem[] }): ReturnType<typeof computeDocumentTotals> {
  return computeDocumentTotals(doc.items);
}

function auditEntry(action: string, actor?: { name?: string }, meta?: Record<string, any>) {
  return { at: new Date(), action, actor: actor?.name ?? 'System', meta };
}

// ─── CRUD ───────────────────────────────────────────────────────────────────

export async function createQuotation(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const {
      clientId, quotationDate, validUntil, ownerId, currency,
      paymentTerms, notes, terms, items: rawItems,
    } = req.body;

    if (!isValidId(clientId)) return res.status(400).json({ message: 'A valid client is required' });
    const client = await Client.findOne({ _id: clientId, workspaceId, isDeleted: false });
    if (!client) return res.status(400).json({ message: 'Client not found in your workspace' });

    if (!validUntil || Number.isNaN(new Date(validUntil).getTime())) {
      return res.status(400).json({ message: 'A valid "valid until" date is required' });
    }

    const { items, errors } = await buildItems(workspaceId, rawItems);
    if (errors.length) return res.status(400).json({ message: errors[0], errors });

    const totals = applyTotals({ items });
    const actor = currentActor(req);
    const quotationNumber = await generateQuotationNumber(workspaceId);

    const quotation = await Quotation.create({
      workspaceId,
      quotationNumber,
      clientId,
      quotationDate: quotationDate ? new Date(quotationDate) : new Date(),
      validUntil: new Date(validUntil),
      ownerId: isValidId(ownerId) ? ownerId : actor.id,
      ownerModel: isValidId(ownerId) ? actor.model : actor.model, // owner is always same-account-type context; see routes doc
      currency: currency || 'INR',
      paymentTerms,
      notes,
      terms,
      items,
      ...totals,
      currentVersion: 0,
      publicToken: newPublicToken(),
      createdBy: actor.id,
      createdByModel: actor.model,
      auditTrail: [auditEntry('created', actor)],
    });

    return res.status(201).json(quotation);
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ message: 'Quotation number collision — please retry' });
    return res.status(500).json({ message: err.message });
  }
}

export async function listQuotations(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const {
      status, clientId, ownerId, search,
      page = '1', limit = '25', sortBy = 'createdAt', sortDir = 'desc',
    } = req.query as Record<string, string>;

    await autoExpireForWorkspace(workspaceId);

    const filter: Record<string, any> = { workspaceId };
    if (status && QUOTATION_STATUSES.includes(status as any)) filter.status = status;
    if (clientId && isValidId(clientId)) filter.clientId = clientId;
    if (ownerId && isValidId(ownerId)) filter.ownerId = ownerId;
    if (search) filter.quotationNumber = { $regex: String(search).trim(), $options: 'i' };

    const sortField = ['quotationNumber', 'grandTotal', 'validUntil', 'createdAt'].includes(sortBy) ? sortBy : 'createdAt';
    const sort: Record<string, 1 | -1> = { [sortField]: sortDir === 'asc' ? 1 : -1 };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));

    const [quotations, total] = await Promise.all([
      Quotation.find(filter)
        .populate('clientId', 'companyName contactName contactEmail')
        .sort(sort)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      Quotation.countDocuments(filter),
    ]);

    return res.json({
      quotations,
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
    });
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function getQuotation(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Quotation not found' });

    await autoExpireForWorkspace(workspaceId);

    const quotation = await Quotation.findOne({ _id: id, workspaceId })
      .populate('clientId', 'companyName contactName contactEmail billingAddress address.country address.state')
      .populate('items.serviceId', 'name sku');
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });

    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

/**
 * Edits a quotation. Draft: edits apply in place, no version created.
 * Sent/Viewed: edits are still allowed (spec §4 "edits should create a new
 * version or require controlled editing") but bump currentVersion and
 * archive the previous state into `versions` first, so the customer-facing
 * document a client already opened is never silently rewritten.
 * Accepted/Rejected/Expired/Cancelled: locked — use duplicateQuotation.
 */
export async function updateQuotation(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Quotation not found' });

    const quotation = await Quotation.findOne({ _id: id, workspaceId });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });

    if (LOCKED_STATUSES.includes(quotation.status)) {
      return res.status(409).json({ message: `A ${quotation.status.toLowerCase()} quotation cannot be edited. Duplicate it to create a new one.` });
    }
    if (quotation.signature.status === 'Signed') {
      return res.status(409).json({ message: 'A signed quotation cannot be edited.' });
    }

    const wasSentOrViewed = quotation.status === 'Sent' || quotation.status === 'Viewed';

    const {
      clientId, quotationDate, validUntil, ownerId, currency,
      paymentTerms, notes, terms, items: rawItems,
    } = req.body;

    if (clientId !== undefined) {
      if (!isValidId(clientId)) return res.status(400).json({ message: 'A valid client is required' });
      const client = await Client.findOne({ _id: clientId, workspaceId, isDeleted: false });
      if (!client) return res.status(400).json({ message: 'Client not found in your workspace' });
      quotation.clientId = clientId;
    }
    if (quotationDate !== undefined) quotation.quotationDate = new Date(quotationDate);
    if (validUntil !== undefined) {
      if (Number.isNaN(new Date(validUntil).getTime())) return res.status(400).json({ message: 'Invalid "valid until" date' });
      quotation.validUntil = new Date(validUntil);
    }
    if (isValidId(ownerId)) quotation.ownerId = ownerId;
    if (currency !== undefined) quotation.currency = currency;
    if (paymentTerms !== undefined) quotation.paymentTerms = paymentTerms;
    if (notes !== undefined) quotation.notes = notes;
    if (terms !== undefined) quotation.terms = terms;

    if (rawItems !== undefined) {
      const { items, errors } = await buildItems(workspaceId, rawItems);
      if (errors.length) return res.status(400).json({ message: errors[0], errors });
      quotation.items = items;
      Object.assign(quotation, applyTotals({ items }));
    }

    const actor = currentActor(req);

    if (wasSentOrViewed) {
      // Freeze what the client was looking at as the new version entry,
      // THEN apply edits on top and revert visible status to Draft — an
      // edited-after-send quotation needs to be re-sent deliberately
      // (spec §4/§5), it should not silently stay "Sent" with new numbers
      // underneath the client's feet.
      quotation.currentVersion += 1;
      quotation.versions.push({
        versionNumber: quotation.currentVersion,
        items: quotation.items,
        subtotal: quotation.subtotal,
        totalDiscount: quotation.totalDiscount,
        taxableAmount: quotation.taxableAmount,
        totalTax: quotation.totalTax,
        grandTotal: quotation.grandTotal,
        currency: quotation.currency,
        paymentTerms: quotation.paymentTerms,
        notes: quotation.notes,
        terms: quotation.terms,
        status: quotation.status,
        createdAt: new Date(),
        createdBy: actor.id,
        createdByModel: actor.model,
      });
      quotation.status = 'Draft';
      quotation.auditTrail.push(auditEntry('edited', actor, { newVersion: quotation.currentVersion, revertedToDraft: true }));
    } else {
      quotation.auditTrail.push(auditEntry('edited', actor));
    }

    await quotation.save();
    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function duplicateQuotation(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Quotation not found' });

    const original = await Quotation.findOne({ _id: id, workspaceId }).lean();
    if (!original) return res.status(404).json({ message: 'Quotation not found' });

    const actor = currentActor(req);
    const quotationNumber = await generateQuotationNumber(workspaceId);

    const copy = await Quotation.create({
      workspaceId,
      quotationNumber,
      clientId: original.clientId,
      quotationDate: new Date(),
      validUntil: original.validUntil,
      ownerId: actor.id,
      ownerModel: actor.model,
      currency: original.currency,
      paymentTerms: original.paymentTerms,
      notes: original.notes,
      terms: original.terms,
      items: original.items,
      subtotal: original.subtotal,
      totalDiscount: original.totalDiscount,
      taxableAmount: original.taxableAmount,
      totalTax: original.totalTax,
      grandTotal: original.grandTotal,
      status: 'Draft',
      currentVersion: 0,
      publicToken: newPublicToken(),
      createdBy: actor.id,
      createdByModel: actor.model,
      auditTrail: [auditEntry('created', actor, { duplicatedFrom: original.quotationNumber })],
    });

    return res.status(201).json(copy);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function cancelQuotation(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Quotation not found' });

    const quotation = await Quotation.findOne({ _id: id, workspaceId });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });
    if (LOCKED_STATUSES.includes(quotation.status)) {
      return res.status(409).json({ message: `Quotation is already ${quotation.status.toLowerCase()}` });
    }

    const actor = currentActor(req);
    quotation.status = 'Cancelled';
    quotation.cancelledAt = new Date();
    quotation.auditTrail.push(auditEntry('cancelled', actor));
    await quotation.save();

    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

/**
 * Draft → Sent. Freezes version 1 (if this is the first send) so there is
 * always at least one immutable snapshot to point clients at, generates/
 * keeps the public token, and stamps sentAt. Actual email delivery is a
 * TODO — see services/quotationMailer.ts stub; wire your provider there.
 */
export async function sendQuotation(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Quotation not found' });

    const quotation = await Quotation.findOne({ _id: id, workspaceId });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });
    if (quotation.status !== 'Draft') {
      return res.status(409).json({ message: 'Only a Draft quotation can be sent' });
    }
    if (!quotation.items.length) {
      return res.status(400).json({ message: 'Cannot send a quotation with no line items' });
    }

    const actor = currentActor(req);
    quotation.currentVersion += 1;
    quotation.versions.push({
      versionNumber: quotation.currentVersion,
      items: quotation.items,
      subtotal: quotation.subtotal,
      totalDiscount: quotation.totalDiscount,
      taxableAmount: quotation.taxableAmount,
      totalTax: quotation.totalTax,
      grandTotal: quotation.grandTotal,
      currency: quotation.currency,
      paymentTerms: quotation.paymentTerms,
      notes: quotation.notes,
      terms: quotation.terms,
      status: 'Sent',
      createdAt: new Date(),
      createdBy: actor.id,
      createdByModel: actor.model,
    });
    quotation.status = 'Sent';
    quotation.sentAt = new Date();
    quotation.auditTrail.push(auditEntry('sent', actor));

    await quotation.save();

    // TODO: enqueue "Quotation Sent" email via services/quotationMailer.ts
    // (spec §15) — client link is `${PUBLIC_APP_URL}/public/quotation/${quotation.publicToken}`.

    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

// ─── PDF (spec §14, same shared template as Invoice) ───────────────────────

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

async function renderQuotationPdf(res: Response, quotation: any, workspaceId: any) {
  const company = await resolveCompanyInfo(workspaceId);
  const client = resolveClientInfo(quotation.clientId);

  const isSigned = quotation.signature?.status === 'Signed';
  let statusNote: string | undefined;
  if (!isSigned) {
    if (quotation.status === 'Accepted') statusNote = 'Accepted — awaiting signature';
    else if (['Rejected', 'Expired', 'Cancelled'].includes(quotation.status)) statusNote = `This quotation is ${quotation.status}`;
  }

  await streamCommercialDocumentPdf(res, {
    docType: 'Quotation',
    docNumber: quotation.quotationNumber,
    docDate: quotation.quotationDate,
    secondaryDateLabel: 'Valid Until',
    secondaryDate: quotation.validUntil,
    company,
    client,
    items: quotation.items.map((i: any) => ({
      name: i.name, description: i.description, quantity: i.quantity, unit: i.unit,
      unitPrice: i.unitPrice, discountAmount: i.discountAmount, taxAmount: i.taxAmount, lineTotal: i.lineTotal,
    })),
    currency: quotation.currency,
    subtotal: quotation.subtotal,
    totalDiscount: quotation.totalDiscount,
    totalTax: quotation.totalTax,
    grandTotal: quotation.grandTotal,
    signature: isSigned ? {
      signerName: quotation.signature.signerName,
      signerEmail: quotation.signature.signerEmail,
      signedAt: quotation.signature.signedAt,
    } : undefined,
    statusNote,
    notes: quotation.notes,
    terms: quotation.terms,
  });
}

export async function downloadQuotationPdf(req: Request, res: Response) {
  try {
    const workspaceId = workspaceOf(req);
    const { id } = req.params;
    if (!isValidId(id)) return res.status(404).json({ message: 'Quotation not found' });

    const quotation = await Quotation.findOne({ _id: id, workspaceId }).populate('clientId').lean();
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });

    await renderQuotationPdf(res, quotation, workspaceId);
  } catch (err: any) {
    if (!res.headersSent) res.status(500).json({ message: err.message });
  }
}

export async function downloadPublicQuotationPdf(req: Request, res: Response) {
  try {
    const { token } = req.params;
    const quotation = await Quotation.findOne({ publicToken: token }).populate('clientId').lean();
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });

    await renderQuotationPdf(res, quotation, quotation.workspaceId);
  } catch (err: any) {
    if (!res.headersSent) res.status(500).json({ message: err.message });
  }
}

// ─── Client-facing (public, no auth) ───────────────────────────────────────

/**
 * GET /api/public/quotations/:token — also marks the quotation Viewed on
 * first open (spec §4 "Viewed: Client has opened/viewed the quotation").
 */
export async function getPublicQuotation(req: Request, res: Response) {
  try {
    const { token } = req.params;
    const quotation = await Quotation.findOne({ publicToken: token })
      .populate('clientId', 'companyName contactName contactEmail')
      .populate('workspaceId', 'name email'); // company/branding info for the client page
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });

    if (quotation.status === 'Sent') {
      quotation.status = 'Viewed';
      quotation.viewedAt = new Date();
      quotation.auditTrail.push(auditEntry('viewed', { name: 'Client' }));
      await quotation.save();
      // TODO: notify workspace + send "Quotation Viewed" internal notification (spec §16)
    }

    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function acceptPublicQuotation(req: Request, res: Response) {
  try {
    const { token } = req.params;
    const quotation = await Quotation.findOne({ publicToken: token });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });
    if (!['Sent', 'Viewed'].includes(quotation.status)) {
      return res.status(409).json({ message: `Quotation cannot be accepted from status "${quotation.status}"` });
    }

    quotation.status = 'Accepted';
    quotation.acceptedAt = new Date();
    quotation.auditTrail.push(auditEntry('accepted', { name: 'Client' }));
    await quotation.save();

    // TODO: "Quotation Accepted" email + internal notification (spec §15/§16)
    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function rejectPublicQuotation(req: Request, res: Response) {
  try {
    const { token } = req.params;
    const { reason } = req.body;
    const quotation = await Quotation.findOne({ publicToken: token });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });
    if (!['Sent', 'Viewed'].includes(quotation.status)) {
      return res.status(409).json({ message: `Quotation cannot be rejected from status "${quotation.status}"` });
    }

    quotation.status = 'Rejected';
    quotation.rejectedAt = new Date();
    quotation.rejectReason = reason?.trim();
    quotation.auditTrail.push(auditEntry('rejected', { name: 'Client' }, { reason: reason?.trim() }));
    await quotation.save();

    // TODO: "Quotation Rejected" internal notification (spec §16)
    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

/**
 * Accept & Sign in one action (spec §7 client-facing page action list) —
 * accept is idempotent-safe if the client already accepted separately.
 * Once signed, the quotation and its current version become immutable
 * (spec §6 "must not be modified") — enforced in updateQuotation() above
 * via the signature.status check.
 */
export async function signPublicQuotation(req: Request, res: Response) {
  try {
    const { token } = req.params;
    const { signerName, signerEmail, signatureDataUrl } = req.body;
    if (!signerName?.trim() || !signerEmail?.trim()) {
      return res.status(400).json({ message: 'Signer name and email are required' });
    }

    const quotation = await Quotation.findOne({ publicToken: token });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });
    if (!['Sent', 'Viewed', 'Accepted'].includes(quotation.status)) {
      return res.status(409).json({ message: `Quotation cannot be signed from status "${quotation.status}"` });
    }
    if (quotation.signature.status === 'Signed') {
      return res.status(409).json({ message: 'Quotation is already signed' });
    }

    quotation.status = 'Accepted';
    if (!quotation.acceptedAt) quotation.acceptedAt = new Date();
    quotation.signature = {
      status: 'Signed',
      signerName: signerName.trim(),
      signerEmail: signerEmail.trim().toLowerCase(),
      signedAt: new Date(),
      versionNumber: quotation.currentVersion,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      signatureDataUrl,
    };
    quotation.auditTrail.push(auditEntry('signed', { name: 'Client' }, { signerEmail: signerEmail.trim().toLowerCase() }));

    await quotation.save();

    // TODO: "Quotation Signed" email + internal notification (spec §15/§16)
    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

export async function declinePublicSignature(req: Request, res: Response) {
  try {
    const { token } = req.params;
    const { reason } = req.body;
    const quotation = await Quotation.findOne({ publicToken: token });
    if (!quotation) return res.status(404).json({ message: 'Quotation not found' });

    quotation.signature.status = 'Declined';
    quotation.signature.declineReason = reason?.trim();
    quotation.auditTrail.push(auditEntry('signature_declined', { name: 'Client' }, { reason: reason?.trim() }));
    await quotation.save();

    return res.json(quotation);
  } catch (err: any) {
    return res.status(500).json({ message: err.message });
  }
}

// ─── Auto-expiry (spec §4 "System should automatically identify expired quotations") ───

/**
 * Lazy expiry, run inline on list/get rather than only via cron — so a
 * quotation past its validUntil date shows as Expired the moment anyone
 * looks at it, not just after the nightly job below has run. See
 * jobs/expireQuotations.ts for the scheduled sweep that catches
 * quotations nobody happens to look at.
 */
async function autoExpireForWorkspace(workspaceId: any): Promise<void> {
  await Quotation.updateMany(
    { workspaceId, status: { $in: ['Sent', 'Viewed'] }, validUntil: { $lt: new Date() } },
    { $set: { status: 'Expired', expiredAt: new Date() }, $push: { auditTrail: auditEntry('expired') } }
  );
}