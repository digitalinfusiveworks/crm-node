import { emitCrmEvent } from '../services/automation/events';
import { Request, Response } from 'express';
import { extractLeadPhones } from '../utils/formLeadPhones';
import mongoose from 'mongoose';
import Lead from '../models/Lead';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import Form, { IFormField } from '../models/Form';
import FormSubmission from '../models/FormSubmission';
import { createActivityNotification } from '../services/notificationService';
import { queueSubmitterConfirmation } from '../services/emailNotificationService';
import { autoConvert, LeadAssignee } from '../services/leadAutoConvert';
import { validatePhone } from '../utils/phone';
import { findUnsafeKey } from '../utils/untrustedInput';

// ─── Types ──────────────────────────────────────────────────────────────────

type LeadSourceValue =
  | 'Website (Organic)' | 'Website (Direct)' | 'Contact Form' | 'Google Ads'
  | 'Meta Ads' | 'LinkedIn Ads' | 'YouTube Ads' | 'Facebook' | 'Instagram'
  | 'LinkedIn' | 'WhatsApp' | 'Chat / Live Chat' | 'SEO (Organic Search)'
  | 'Email Marketing' | 'Cold Call' | 'Cold Email' | 'Business Development'
  | 'Walk-in Customer' | 'Customer Referral' | 'Employee Referral' | 'Partner Referral'
  | 'Trade Show / Expo' | 'Seminar / Webinar' | 'Offline Advertisement'
  | 'Public Relations' | 'Web Research' | 'Purchased Database' | 'Data Import'
  | 'Online Store' | 'Marketplace' | 'Existing Customer' | 'Other';


type OwnerModel = 'User' | 'TeamMember';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function genFieldId(): string {
  return 'f_' + Math.random().toString(36).slice(2, 9);
}

// "phone" fields only — which country codes the public picker offers.
// Empty/undefined means unrestricted (all countries shown), matching
// PhoneInput's own fallback, so an emptied-out list is stored as undefined
// rather than literally as [].
function normalizeAllowedCountries(raw: any): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const isoList = [...new Set(
    raw
      .filter((c: any) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c))
      .map((c: string) => c.toUpperCase())
  )];
  return isoList.length ? isoList : undefined;
}

/** Normalize incoming field payloads — fills missing ids/order, strips unknown keys */
function normalizeFields(fields: any[]): IFormField[] {
  if (!Array.isArray(fields)) return [];
  return fields.map((f, i) => ({
    id:          f.id || genFieldId(),
    type:        f.type,
    label:       f.label || 'Untitled field',
    placeholder: f.placeholder || '',
    required:    !!f.required,
    options:     Array.isArray(f.options) ? f.options : undefined,
    allowedCountries: normalizeAllowedCountries(f.allowedCountries),
    order:       typeof f.order === 'number' ? f.order : i,
  }));
}

function convRate(views: number, submissions: number): number {
  if (!views) return 0;
  return Math.round((submissions / views) * 1000) / 10; // 1 decimal place
}

function serializeForm(f: any) {
  const stats = f.stats || { views: 0, submissions: 0 };
  return {
    _id:         f._id,
    name:        f.name,
    title:       f.title || '',
    description: f.description,
    status:      f.status,
    fields:      [...(f.fields || [])].sort((a: any, b: any) => a.order - b.order),
    design:      f.design || { primaryColor: '#6d54f4', submitButtonText: 'Submit', successMessage: 'Thanks! We received your submission.' },
    stats:       { views: stats.views || 0, submissions: stats.submissions || 0, conversionRate: convRate(stats.views || 0, stats.submissions || 0) },
    createdAt:   f.createdAt,
    updatedAt:   f.updatedAt,
  };
}

function fmtDateTime(d: Date): string {
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())} ${months[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveLeadSource(submission: any): LeadSourceValue {
  if (submission.utmSource) {
    const s = submission.utmSource.toLowerCase();
    if (s.includes('linkedin'))  return 'LinkedIn';
    if (s.includes('referral'))  return 'Partner Referral';
    if (s.includes('webinar'))   return 'Seminar / Webinar';
    if (s.includes('event'))     return 'Trade Show / Expo';
    if (s.includes('google') || s.includes('paid') || s.includes('ads')) return 'Google Ads';
  }
  return 'Contact Form'; // default bucket for embedded/website forms
}

async function validateFormLeadOwner(ownerId: string, ownerModel: OwnerModel, workspaceId: string) {
  if (!ownerId) return { ok: false, msg: 'ownerId is required' };
  if (!['User', 'TeamMember'].includes(ownerModel)) return { ok: false, msg: 'ownerModel must be "User" or "TeamMember"' };
  if (ownerModel === 'User') {
    const exists = await User.exists({ _id: ownerId });
    return exists ? { ok: true } : { ok: false, msg: 'User not found' };
  }
  const exists = await TeamMember.exists({ _id: ownerId, invitedBy: workspaceId });
  return exists ? { ok: true } : { ok: false, msg: 'Team member not found in your workspace' };
}

/** Core conversion logic shared by the single and bulk endpoints. Throws a
 *  {status, message} style error object on failure so callers can decide
 *  whether to abort (single) or record-and-continue (bulk). */
async function convertOneSubmission(
  submissionId: string,
  workspaceId: string,
  ownerId: string | null,
  ownerModel: OwnerModel | null,
  assignee: LeadAssignee | null = null,
) {
  const submission = await FormSubmission.findOne({
    _id: submissionId, workspaceId, isDeleted: { $ne: true },
  }).populate('formId', 'name title fields');

  if (!submission) {
    const err: any = new Error('Submission not found'); err.status = 404; throw err;
  }

  // ── 4. Prevent duplicate lead creation ──
  if (submission.convertedToLead) {
    const err: any = new Error('This submission has already been converted to a lead');
    err.status = 409;
    err.leadId = submission.leadId;
    throw err;
  }

  const form: any = submission.formId;
  const fields = form?.fields || [];
  const emailField     = fields.find((f: any) => f.type === 'email');
  const nameField       = fields.find((f: any) => f.type === 'text');
  const companyField   = fields.find((f: any) => /company/i.test(f.label || ''));

  const name     = (nameField && submission.data?.[nameField.id]) || '';
  const email    = (emailField && submission.data?.[emailField.id]) || '';
  // Plain phone field → Lead.phone; only a field labelled "WhatsApp" → Lead.whatsapp
  // (see utils/formLeadPhones.ts). Country codes ride along for "phone"-type fields.
  const { phone, countryIso, whatsapp, whatsappCountryIso } = extractLeadPhones(fields, submission.data as Record<string, any>);
  const company  = (companyField && submission.data?.[companyField.id]) || form?.name || 'Unknown';

  // A Lead only requires a name now (email/whatsapp/company are all optional),
  // so that's the one thing a form needs to capture before it can create one.
  if (!name) {
    const err: any = new Error(`"${form?.name}" has no name field — can't create a lead without a name`);
    err.status = 400; throw err;
  }

  // ── 2. Assign owner while converting ──
  let resolvedOwnerId = ownerId;
  let resolvedOwnerModel: OwnerModel | null = ownerModel;
  if (resolvedOwnerId) {
    const check = await validateFormLeadOwner(resolvedOwnerId, resolvedOwnerModel!, workspaceId);
    if (!check.ok) { const err: any = new Error(check.msg); err.status = 400; throw err; }
  } else {
    resolvedOwnerId = workspaceId;
    resolvedOwnerModel = 'User';
  }

  // ── 3. Apply lead source automatically ──
  const leadSource = resolveLeadSource(submission);
  const now = new Date();

 const lead = await Lead.create({
    workspaceId,
    name, email,
    phone, countryIso: phone ? countryIso : undefined,
    whatsapp, whatsappCountryIso: whatsapp ? whatsappCountryIso : undefined,
    company,
    status: assignee ? 'Assigned' : 'Not Contacted',
    source: leadSource,
    origin: { kind: 'form', refId: (form as any)?._id, name: String(form?.name || '').slice(0, 200) },
    ownerId: resolvedOwnerId,
    ownerModel: resolvedOwnerModel!,
    assignedToId: assignee?.id || resolvedOwnerId,
    assignedToModel: assignee?.model || resolvedOwnerModel!,
    tags: [`Form: ${form?.name || 'Untitled'}`],
    notes: [
      `Auto-created from form "${form?.name}".`,
      submission.source ? `Submitted from: ${submission.source}` : null,
      submission.utmSource ? `UTM: ${submission.utmSource} / ${submission.utmMedium || '—'} / ${submission.utmCampaign || '—'}` : null,
    ].filter(Boolean).join(' '),
    lastActivityAt: now,
    activity: [{
      at: now,
      text: `Lead created from form submission ("${form?.name}") on ${fmtDateTime(now)}`,
      type: 'created',
    }],
  });

  submission.convertedToLead = true;
  submission.leadId = lead._id as any;
  submission.convertedAt = now;
  await submission.save();

  emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_created', recordType: 'lead', recordId: String(lead._id) });
  emitCrmEvent({ workspaceId: String(workspaceId), type: 'form_submitted', recordType: 'lead', recordId: String(lead._id), data: { originId: String((form as any)?._id) } });
  if ((lead as any).source) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_source', recordType: 'lead', recordId: String(lead._id), data: { source: (lead as any).source } });
  return lead;
}

/**
 * @swagger
 * /api/forms/submissions/{id}/convert-to-lead:
 *   post:
 *     summary: Convert a single submission to a lead
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function convertSubmissionToLead(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { ownerId, ownerModel } = req.body || {};
    const lead = await convertOneSubmission(
      String(req.params.id),
      workspaceId,
      ownerId || null,
      (ownerModel as OwnerModel) || null
    );
    res.status(201).json({ message: 'Converted to lead', lead });
  } catch (err: any) {
    res.status(err.status || 500).json({ message: err.message || 'Failed to convert to lead', leadId: err.leadId });
  }
}

/**
 * @swagger
 * /api/forms/submissions/bulk-convert-to-leads:
 *   post:
 *     summary: Convert multiple submissions to leads in one go — skips any already converted
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function bulkConvertSubmissionsToLeads(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { submissionIds, ownerId, ownerModel } = req.body || {};
    if (!Array.isArray(submissionIds) || !submissionIds.length) {
      res.status(400).json({ message: 'submissionIds array is required' });
      return;
    }

    const converted: any[] = [];
    const skipped: { id: string; reason: string }[] = [];

    for (const id of submissionIds) {
      try {
        const lead = await convertOneSubmission(
          String(id),
          workspaceId,
          ownerId || null,
          (ownerModel as OwnerModel) || null
        );
        converted.push({ submissionId: id, leadId: lead._id });
      } catch (e: any) {
        skipped.push({ id, reason: e.message || 'Failed' });
      }
    }

    res.json({
      message: `${converted.length} converted, ${skipped.length} skipped`,
      converted, skipped,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Bulk conversion failed' });
  }
}

// ─── Authenticated CRUD ───────────────────────────────────────────────────────

/**
 * @swagger
 * /api/forms:
 *   post:
 *     summary: Create a new form (starts as draft)
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function createForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, title, description, fields } = req.body;

    const form = await Form.create({
      workspaceId,
      name:        name?.trim() || 'Untitled form',
      title:       title?.trim() || '',
      description: description || '',
      fields:      normalizeFields(fields || []),
      creatorId:    (req as any).userId,
      creatorModel: (req as any).accountType === 'member' ? 'TeamMember' : 'User',
    });

    res.status(201).json({ form: serializeForm(form) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to create form' });
  }
}

/**
 * @swagger
 * /api/forms:
 *   get:
 *     summary: List all forms in the workspace, with view/submission stats
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function listForms(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const forms = await Form.find({ workspaceId, isDeleted: { $ne: true } }).sort({ updatedAt: -1 }).lean();
    res.json({ forms: forms.map(serializeForm), total: forms.length });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to list forms' });
  }
}

/**
 * @swagger
 * /api/forms/{id}:
 *   get:
 *     summary: Get a single form (full field config) for editing
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function getForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await Form.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Form not found' }); return; }
    res.json({ form: serializeForm(form) });
  } catch {
    res.status(400).json({ message: 'Invalid form id' });
  }
}

/**
 * @swagger
 * /api/forms/{id}:
 *   put:
 *     summary: Update a form's name, title, description, fields, or design
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function updateForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await Form.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Form not found' }); return; }

    const { name, title, description, fields, design } = req.body;
    if (name !== undefined)        form.name = name.trim() || form.name;
    if (title !== undefined)       form.title = title;
    if (description !== undefined) form.description = description;
    if (fields !== undefined)      form.fields = normalizeFields(fields);
    if (design !== undefined)      form.design = { ...form.design, ...design };

    await form.save();
    res.json({ form: serializeForm(form) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to update form' });
  }
}

/**
 * @swagger
 * /api/forms/{id}:
 *   delete:
 *     summary: Delete a form and its submissions
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function deleteForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await Form.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!form) { res.status(404).json({ message: 'Form not found' }); return; }
    await FormSubmission.updateMany(
      { formId: form._id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } }
    );
    res.json({ message: 'Form deleted' });
  } catch {
    res.status(400).json({ message: 'Invalid form id' });
  }
}

/**
 * @swagger
 * /api/forms/{id}/publish:
 *   patch:
 *     summary: Toggle a form between draft and published
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function togglePublish(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await Form.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Form not found' }); return; }

    if (form.status === 'published') {
      form.status = 'draft';
    } else {
      if (!form.fields.length) {
        res.status(400).json({ message: 'Add at least one field before publishing' });
        return;
      }
      form.status = 'published';
    }
    await form.save();
    res.json({ form: serializeForm(form) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to update status' });
  }
}

/**
 * @swagger
 * /api/forms/{id}/duplicate:
 *   post:
 *     summary: Duplicate a form as a new draft
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function duplicateForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const source = await Form.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } }).lean();
    if (!source) { res.status(404).json({ message: 'Form not found' }); return; }

    const copy = await Form.create({
      workspaceId,
      name:        `${source.name} (copy)`,
      title:       source.title || '',
      description: source.description,
      status:      'draft',
      fields:      source.fields,
      design:      source.design,
      creatorId:    (req as any).userId,
      creatorModel: (req as any).accountType === 'member' ? 'TeamMember' : 'User',
    });

    res.status(201).json({ form: serializeForm(copy) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to duplicate form' });
  }
}

// ─── Submissions (authenticated) ──────────────────────────────────────────────

// List submissions across all forms in the workspace (or one form via
// ?formId=). Supports ?search= (name/email/form name), ?dateFrom=/?dateTo=
// (submittedAt range), and ?page=/?limit= pagination.
// Full param docs live on the route in routes/forms.ts (that's what
// swagger-jsdoc actually scans — see config/swagger.ts `apis` glob).
export async function listSubmissions(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { formId, search, dateFrom, dateTo } = req.query as Record<string, string>;

    const pageNum = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));

    const filter: any = { workspaceId, isDeleted: { $ne: true } };
    if (formId) filter.formId = formId;

    // Date range filter on submittedAt. dateTo is bumped to end-of-day so a
    // date like "2026-08-14" also includes submissions made later that day.
    if (dateFrom || dateTo) {
      filter.submittedAt = {};
      if (dateFrom) filter.submittedAt.$gte = new Date(dateFrom);
      if (dateTo) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        filter.submittedAt.$lte = end;
      }
    }

    // Name/email live inside the submission's dynamic `data` blob, keyed by
    // each form's own field ids — they only exist once we've populated the
    // form and shaped the row below, so a text search can't be pushed down
    // into the Mongo query itself. We pull a generously-capped batch that
    // already matches formId/date at the DB level, shape it, then filter +
    // paginate by search term in application code. 2000 is comfortably
    // above what a single workspace should be searching through at once —
    // if that ever becomes a real ceiling, name/email would need to be
    // denormalized onto FormSubmission at write time so this can move back
    // into the Mongo query.
    const raw = await FormSubmission.find(filter)
      .sort({ submittedAt: -1 })
      .limit(2000)
      .populate('formId', 'name fields')
      .lean();

    const shaped = raw.map((s: any) => {
      const fields: IFormField[] = s.formId?.fields || [];
      const emailField = fields.find(f => f.type === 'email');
      const nameField  = fields.find(f => f.type === 'text');
      const sortedFields = [...fields].sort((a: any, b: any) => a.order - b.order);

      return {
        _id:         s._id,
        formId:      s.formId?._id,
        formName:    s.formId?.name || 'Deleted form', // internal name — shown in the submissions list
        name:        (nameField && s.data?.[nameField.id]) || '—',
        email:       (emailField && s.data?.[emailField.id]) || '—',
        data:        s.data,
        formFields:  sortedFields, // field definitions (label/type/order) so the UI can render each answer with its label
        source:      s.source,
        utmSource:   s.utmSource,
        utmMedium:   s.utmMedium,
        utmCampaign: s.utmCampaign,
        submittedAt: s.submittedAt,
        // NEW — so the frontend can render the "already converted" state
        convertedToLead: s.convertedToLead || false,
        leadId:          s.leadId || null,
      };
    });

    const term = typeof search === 'string' ? search.trim().toLowerCase() : '';
    const matched = term
      ? shaped.filter((s) =>
          s.name.toLowerCase().includes(term) ||
          s.email.toLowerCase().includes(term) ||
          s.formName.toLowerCase().includes(term)
        )
      : shaped;

    const total = matched.length;
    const start = (pageNum - 1) * limitNum;
    const pageItems = matched.slice(start, start + limitNum);

    res.json({
      submissions: pageItems,
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.max(1, Math.ceil(total / limitNum)) },
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to list submissions' });
  }
}

/**
 * @swagger
 * /api/forms/submissions/{id}:
 *   delete:
 *     summary: Delete a single submission
 *     tags: [Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function deleteSubmission(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const sub = await FormSubmission.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!sub) { res.status(404).json({ message: 'Submission not found' }); return; }
    await Form.findByIdAndUpdate(sub.formId, { $inc: { 'stats.submissions': -1 } });
    res.json({ message: 'Submission deleted' });
  } catch {
    res.status(400).json({ message: 'Invalid submission id' });
  }
}

/** Delete several submissions at once. Ids from another workspace, or already deleted, are skipped. */
export async function bulkDeleteSubmissions(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const raw = req.body?.submissionIds;
    const ids = Array.isArray(raw) ? [...new Set(raw.map(String))].filter((id) => /^[a-f\d]{24}$/i.test(id)) : [];
    if (!ids.length) { res.status(400).json({ message: 'submissionIds is required' }); return; }
    if (ids.length > 500) { res.status(400).json({ message: 'Delete at most 500 at a time' }); return; }

    const deletedIds: string[] = [];
    const perForm = new Map<string, number>();
    // One at a time so two people deleting together can't lower a form's count twice.
    for (const id of ids) {
      const sub = await FormSubmission.findOneAndUpdate(
        { _id: id, workspaceId, isDeleted: { $ne: true } },
        { $set: { isDeleted: true, deletedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!sub) continue;
      deletedIds.push(id);
      const formKey = String(sub.formId);
      perForm.set(formKey, (perForm.get(formKey) || 0) + 1);
    }
    for (const [formId, n] of perForm) {
      await Form.findByIdAndUpdate(formId, { $inc: { 'stats.submissions': -n } });
    }
    res.json({ message: `${deletedIds.length} submission(s) deleted`, deleted: deletedIds.length, deletedIds });
  } catch (err) {
    console.error('[forms/bulkDeleteSubmissions]', err);
    res.status(500).json({ message: 'Could not delete the submissions' });
  }
}

// ─── Public / embeddable endpoints (NO auth — called from any website) ──────

/**
 * @swagger
 * /api/public/forms/{id}:
 *   get:
 *     summary: Fetch a published form's field config (for embedding). Also counts a view.
 *     tags: [Public Forms]
 */
export async function getPublicForm(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(404).json({ message: 'Form not found' });
      return;
    }
    const form = await Form.findOneAndUpdate(
      { _id: req.params.id, status: 'published', isDeleted: { $ne: true } },
      { $inc: { 'stats.views': 1 } },
      { returnDocument: 'after' }
    ).lean();

    if (!form) { res.status(404).json({ message: 'Form not found or not published' }); return; }

    // Only expose what the embed needs — never leak workspaceId, creator, etc.
    // "title" is the public-facing heading; falls back to the internal "name" for
    // forms created before the title field existed.
    res.json({
      form: {
        _id:    form._id,
        title:  form.title || form.name,
        description: form.description,
        fields: [...form.fields].sort((a, b) => a.order - b.order),
        design: form.design,
      },
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load form' });
  }
}

/**
 * @swagger
 * /api/public/forms/{id}/submit:
 *   post:
 *     summary: Submit a published form from any embedding website
 *     tags: [Public Forms]
 */
export async function submitPublic(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(404).json({ message: 'Form not found' });
      return;
    }
    const form = await Form.findOne({ _id: req.params.id, status: 'published', isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Form not found or not published' }); return; }

    const { data, source, utmSource, utmMedium, utmCampaign } = req.body;
    if (!data || typeof data !== 'object') {
      res.status(400).json({ message: 'Missing submission data' });
      return;
    }
    // Public + unauthenticated: refuse field names that mongoose would read as paths or
    // inherited properties (CVE-2026-125117 class) before they reach the Mixed `data` field.
    if (findUnsafeKey(data)) {
      res.status(400).json({ message: 'Submission contains a field name that is not allowed' });
      return;
    }

    const missing = form.fields.filter(f => f.required && !String(data[f.id] ?? '').trim());
    if (missing.length) {
      res.status(400).json({ message: `Missing required field(s): ${missing.map(f => f.label).join(', ')}` });
      return;
    }

    // "phone"-type fields store raw national digits in data[f.id] plus a
    // companion data[`${f.id}__countryIso`] (set by <PhoneInput> client-side) —
    // validate the length-against-country rule here as a backstop, same as
    // leads/deals/clients/appointment forms. Optional-aware: only checked
    // when a number was actually given.
    for (const f of form.fields) {
      if (f.type !== 'phone') continue;
      const rawPhone = String(data[f.id] ?? '').trim();
      if (!rawPhone) continue;
      const countryIso = data[`${f.id}__countryIso`];
      const phoneCheck = validatePhone(countryIso, rawPhone);
      if (!phoneCheck.valid) {
        res.status(400).json({ message: `${f.label}: ${phoneCheck.message}` });
        return;
      }
    }

    const submission = await FormSubmission.create({
      formId: form._id,
      workspaceId: form.workspaceId,
      data,
      source:      source || '',
      utmSource:   utmSource || '',
      utmMedium:   utmMedium || '',
      utmCampaign: utmCampaign || '',
    });

    form.stats.submissions += 1;
    await form.save();

    // Watch here means "anyone following this Form" — submissions are too frequent/ephemeral
    // to watch individually, so the record people follow is the Form itself.
    await createActivityNotification({
      workspaceId: String(form.workspaceId),
      baseRecipientIds: [String(form.creatorId)],
      module: 'form',
      entityId: String(form._id),
      event: 'submission-received',
      title: 'New form submission',
      message: `${form.name} received a new submission`,
      link: `/dashboard/forms?openId=${form._id}&tab=submissions`,
    });

    // Confirmation email to the person who submitted — only if the submission
    // has an email address and the owner hasn't switched this row off.
    // Charged to the workspace's email credits. Never throws.
    void queueSubmitterConfirmation({
      kind: 'form',
      workspaceId: form.workspaceId,
      submissionId: submission._id as any,
      formId: form._id as any,
      formName: form.title || form.name,
      fields: form.fields,
      data,
      submittedAt: (submission as any).createdAt,
    });

    // Only when the workspace switched auto-convert on; runs after the reply.
    void autoConvert(String(form.workspaceId), form.title || form.name, (manager) =>
      convertOneSubmission(String(submission._id), String(form.workspaceId), null, null, manager));

    res.status(201).json({ message: 'Submitted', successMessage: form.design.successMessage });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to submit form' });
  }
}