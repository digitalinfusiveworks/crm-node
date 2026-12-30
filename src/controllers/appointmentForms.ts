import { emitCrmEvent } from '../services/automation/events';
import { Request, Response } from 'express';
import { extractLeadPhones } from '../utils/formLeadPhones';
import mongoose from 'mongoose';
import Lead from '../models/Lead';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { fromZonedTime, toZonedTime } from 'date-fns-tz';
import AppointmentForm, { IAppointmentFormField } from '../models/AppointmentForm';
import AppointmentSubmission from '../models/AppointmentSubmission';
import AppointmentSlot from '../models/AppointmentSlot';
import { createActivityNotification } from '../services/notificationService';
import { queueSubmitterConfirmation } from '../services/emailNotificationService';
import { autoConvert, LeadAssignee } from '../services/leadAutoConvert';
import { validatePhone } from '../utils/phone';
import { LeadSource } from '../constants/leadOptions';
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

/** Normalize incoming field payloads — fills missing ids/order, strips unknown keys */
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

function normalizeFields(fields: any[]): IAppointmentFormField[] {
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
    availability: f.availability,
    fields:      [...(f.fields || [])].sort((a: any, b: any) => a.order - b.order),
    design:      f.design || { primaryColor: '#6d54f4', submitButtonText: 'Book Now', successMessage: 'Thanks! Your appointment is booked.' },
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

// Lead.source is a fixed enum — map booking origin to the closest bucket
// while keeping the precise "where it came from" detail in notes/tags.
function resolveLeadSource(submission: any): LeadSource {
  if (submission.utmSource) {
    const s = submission.utmSource.toLowerCase();
    if (s.includes('linkedin'))  return 'LinkedIn';
    if (s.includes('referral'))  return 'Partner Referral';
    if (s.includes('webinar'))   return 'Seminar / Webinar';
    if (s.includes('event'))     return 'Trade Show / Expo';
    if (s.includes('google') || s.includes('paid') || s.includes('ads')) return 'Google Ads';
  }
  return 'Contact Form';
}

async function validateOwner(ownerId: string, ownerModel: OwnerModel, workspaceId: string) {
  if (!ownerId) return { ok: false, msg: 'ownerId is required' };
  if (!['User', 'TeamMember'].includes(ownerModel)) return { ok: false, msg: 'ownerModel must be "User" or "TeamMember"' };
  if (ownerModel === 'User') {
    const exists = await User.exists({ _id: ownerId });
    return exists ? { ok: true } : { ok: false, msg: 'User not found' };
  }
  const exists = await TeamMember.exists({ _id: ownerId, invitedBy: workspaceId });
  return exists ? { ok: true } : { ok: false, msg: 'Team member not found in your workspace' };
}

/** Core conversion logic shared by the single and bulk endpoints. */
async function convertOneSubmission(
  submissionId: string,
  workspaceId: string,
  ownerId: string | null,
  ownerModel: OwnerModel | null,
  assignee: LeadAssignee | null = null,
) {
  const submission = await AppointmentSubmission.findOne({
    _id: submissionId, workspaceId, isDeleted: { $ne: true },
  }).populate('appointmentFormId', 'name title fields');

  if (!submission) {
    const err: any = new Error('Submission not found'); err.status = 404; throw err;
  }

  if (submission.convertedToLead) {
    const err: any = new Error('This submission has already been converted to a lead');
    err.status = 409;
    err.leadId = submission.leadId;
    throw err;
  }

  const form: any = submission.appointmentFormId;
  const fields = form?.fields || [];
  const emailField    = fields.find((f: any) => f.type === 'email');
  // const nameField      = fields.find((f: any) => f.type === 'text');
  const nameField =
  fields.find((f: any) => /name/i.test(f.label || '') && f.type === 'text') ||
  fields.find((f: any) => f.type === 'text');
  const companyField  = fields.find((f: any) => /company/i.test(f.label || ''));

  const name     = (nameField && submission.data?.[nameField.id]) || '';
  const email    = (emailField && submission.data?.[emailField.id]) || '';
  // Plain phone field → Lead.phone; only a field labelled "WhatsApp" → Lead.whatsapp
  // (see utils/formLeadPhones.ts). Country codes ride along for "phone"-type fields.
  const { phone, countryIso, whatsapp, whatsappCountryIso } = extractLeadPhones(fields, submission.data as Record<string, any>);
  const company  = (companyField && submission.data?.[companyField.id]) || form?.name || 'Unknown';

  if (!name) {
    const err: any = new Error(`"${form?.name}" has no name field — can't create a lead without a name`);
    err.status = 400; throw err;
  }

  let resolvedOwnerId = ownerId;
  let resolvedOwnerModel: OwnerModel | null = ownerModel;
  if (resolvedOwnerId) {
    const check = await validateOwner(resolvedOwnerId, resolvedOwnerModel!, workspaceId);
    if (!check.ok) { const err: any = new Error(check.msg); err.status = 400; throw err; }
  } else {
    resolvedOwnerId = workspaceId;
    resolvedOwnerModel = 'User';
  }

  const leadSource = resolveLeadSource(submission);
  const now = new Date();

  const bookingNote = submission.bookedSlot
    ? `Booked slot: ${new Date(submission.bookedSlot.startAt).toLocaleString()}${submission.cancelled ? ' (cancelled)' : ''}.`
    : null;

  const lead = await Lead.create({
    workspaceId,
    name, email,
    phone, countryIso: phone ? countryIso : undefined,
    whatsapp, whatsappCountryIso: whatsapp ? whatsappCountryIso : undefined,
    company,
  status: assignee ? 'Assigned' : 'Not Contacted',
    source: leadSource,
    origin: { kind: 'appointment', refId: (form as any)?._id, name: String(form?.name || '').slice(0, 200) },
    ownerId: resolvedOwnerId,
    ownerModel: resolvedOwnerModel!,
    assignedToId: assignee?.id || resolvedOwnerId,
    assignedToModel: assignee?.model || resolvedOwnerModel!,
    tags: [`Appointment: ${form?.name || 'Untitled'}`],
    notes: [
      `Auto-created from appointment form "${form?.name}".`,
      submission.source ? `Submitted from: ${submission.source}` : null,
      submission.utmSource ? `UTM: ${submission.utmSource} / ${submission.utmMedium || '—'} / ${submission.utmCampaign || '—'}` : null,
      bookingNote,
    ].filter(Boolean).join(' '),
    lastActivityAt: now,
    activity: [{
      at: now,
      text: `Lead created from appointment booking ("${form?.name}") on ${fmtDateTime(now)}`,
      type: 'created',
    }],
  });

  submission.convertedToLead = true;
  submission.leadId = lead._id as any;
  submission.convertedAt = now;
  await submission.save();

  emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_created', recordType: 'lead', recordId: String(lead._id) });
  emitCrmEvent({ workspaceId: String(workspaceId), type: 'appointment_booked', recordType: 'lead', recordId: String(lead._id), data: { originId: String((form as any)?._id) } });
  if ((lead as any).source) emitCrmEvent({ workspaceId: String(workspaceId), type: 'lead_source', recordType: 'lead', recordId: String(lead._id), data: { source: (lead as any).source } });
  return lead;
}

// ─── Availability ────────────────────────────────────────────────────────



function generateCandidateSlots(availability: any, days: number): { startAt: Date; endAt: Date }[] {
  const slots: { startAt: Date; endAt: Date }[] = [];
  if (!availability) return slots;
  const { slotDurationMinutes, bufferMinutes, weeklySchedule, timezone } = availability;
  const tz = timezone || 'UTC';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');

  for (let d = 0; d < days; d++) {
    const zonedNow = toZonedTime(now, tz);           // was utcToZonedTime
    const day = new Date(zonedNow);
    day.setDate(day.getDate() + d);
    const dow = day.getDay();

    const daySchedules = (weeklySchedule || []).filter((s: any) => s.enabled && s.dayOfWeek === dow);

    for (const sched of daySchedules) {
      const [startH, startM] = sched.startTime.split(':').map(Number);
      const [endH, endM] = sched.endTime.split(':').map(Number);

      const y = day.getFullYear(), m = day.getMonth(), dd = day.getDate();
      const dateStr = `${y}-${pad(m + 1)}-${pad(dd)}`;

      let cursor = fromZonedTime(`${dateStr} ${pad(startH)}:${pad(startM)}:00`, tz);   // was zonedTimeToUtc
      const dayEnd = fromZonedTime(`${dateStr} ${pad(endH)}:${pad(endM)}:00`, tz);      // was zonedTimeToUtc

      while (true) {
        const slotEnd = new Date(cursor.getTime() + slotDurationMinutes * 60000);
        if (slotEnd > dayEnd) break;
        if (cursor > now) slots.push({ startAt: new Date(cursor), endAt: new Date(slotEnd) });
        cursor = new Date(slotEnd.getTime() + (bufferMinutes || 0) * 60000);
      }
    }
  }
  return slots;
}



async function computeOpenSlots(form: any) {
  const availability: any = form.availability;
  const days = availability?.bookingWindowDays || 30;
  const candidates = generateCandidateSlots(availability, days);

  const windowEnd = new Date(); windowEnd.setDate(windowEnd.getDate() + days + 1);
  const existing = await AppointmentSlot.find({
    appointmentFormId: form._id,
    startAt: { $gte: new Date(), $lte: windowEnd },
  }).lean();

  const bookedTimes = new Set(existing.filter((s) => s.isBooked).map((s) => s.startAt.getTime()));
  const manualOpen = existing.filter((s) => s.source === 'manual' && !s.isBooked);

  return [
    ...candidates.filter((c) => !bookedTimes.has(c.startAt.getTime())).map((s) => ({ startAt: s.startAt, endAt: s.endAt, source: 'recurring' as const })),
    ...manualOpen.map((s) => ({ startAt: s.startAt, endAt: s.endAt, source: 'manual' as const, slotId: s._id })),
  ].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

/** Releases a booked slot back into the pool. Manual slots just flip back to
 *  open; recurring slots only exist as documents while booked, so they're
 *  deleted (which makes that time computable/open again). */
async function releaseSlot(submission: any) {
  if (!submission.bookedSlot) return;
  const existing = await AppointmentSlot.findOne({ appointmentFormId: submission.appointmentFormId, startAt: submission.bookedSlot.startAt });
  if (!existing) return;
  if (existing.source === 'manual') {
    existing.isBooked = false;
    existing.submissionId = null;
    await existing.save();
  } else {
    await AppointmentSlot.deleteOne({ _id: existing._id });
  }
}

/**
 * @swagger
 * /api/appointment-forms/submissions/{id}/convert-to-lead:
 *   post:
 *     summary: Convert a single booking to a lead
 *     tags: [Appointment Forms]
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
 * /api/appointment-forms/submissions/bulk-convert-to-leads:
 *   post:
 *     summary: Convert multiple bookings to leads in one go — skips any already converted
 *     tags: [Appointment Forms]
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
 * /api/appointment-forms:
 *   post:
 *     summary: Create a new appointment form (starts as draft)
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function createAppointmentForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, title, description, fields, availability } = req.body;

    const form = await AppointmentForm.create({
      workspaceId,
      name:        name?.trim() || 'Untitled appointment form',
      title:       title?.trim() || '',
      description: description || '',
      fields:      normalizeFields(fields || []),
      ...(availability ? { availability } : {}),
      creatorId:    (req as any).userId,
      creatorModel: (req as any).accountType === 'member' ? 'TeamMember' : 'User',
    });

    res.status(201).json({ form: serializeForm(form) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to create appointment form' });
  }
}

/**
 * @swagger
 * /api/appointment-forms:
 *   get:
 *     summary: List all appointment forms in the workspace, with view/booking stats
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function listAppointmentForms(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const forms = await AppointmentForm.find({ workspaceId, isDeleted: { $ne: true } }).sort({ updatedAt: -1 }).lean();
    res.json({ forms: forms.map(serializeForm), total: forms.length });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to list appointment forms' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/{id}:
 *   get:
 *     summary: Get a single appointment form for editing
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function getAppointmentForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await AppointmentForm.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Appointment form not found' }); return; }
    res.json({ form: serializeForm(form) });
  } catch {
    res.status(400).json({ message: 'Invalid appointment form id' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/{id}:
 *   put:
 *     summary: Update an appointment form's name, title, description, fields, design, or availability
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function updateAppointmentForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await AppointmentForm.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Appointment form not found' }); return; }

    const { name, title, description, fields, design, availability } = req.body;
    if (name !== undefined)         form.name = name.trim() || form.name;
    if (title !== undefined)        form.title = title;
    if (description !== undefined)  form.description = description;
    if (fields !== undefined)       form.fields = normalizeFields(fields);
    if (design !== undefined)       form.design = { ...form.design, ...design };
    if (availability !== undefined) form.availability = { ...(form.availability as any), ...availability } as any;

    await form.save();
    res.json({ form: serializeForm(form) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to update appointment form' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/{id}:
 *   delete:
 *     summary: Delete an appointment form and its bookings
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function deleteAppointmentForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await AppointmentForm.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!form) { res.status(404).json({ message: 'Appointment form not found' }); return; }
    await AppointmentSubmission.updateMany(
      { appointmentFormId: form._id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } }
    );
    res.json({ message: 'Appointment form deleted' });
  } catch {
    res.status(400).json({ message: 'Invalid appointment form id' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/{id}/publish:
 *   patch:
 *     summary: Toggle an appointment form between draft and published
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function togglePublish(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await AppointmentForm.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Appointment form not found' }); return; }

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
 * /api/appointment-forms/{id}/duplicate:
 *   post:
 *     summary: Duplicate an appointment form as a new draft
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function duplicateAppointmentForm(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const source = await AppointmentForm.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } }).lean();
    if (!source) { res.status(404).json({ message: 'Appointment form not found' }); return; }

    const copy = await AppointmentForm.create({
      workspaceId,
      name:        `${source.name} (copy)`,
      title:       source.title || '',
      description: source.description,
      status:      'draft',
      availability: source.availability,
      fields:      source.fields,
      design:      source.design,
      creatorId:    (req as any).userId,
      creatorModel: (req as any).accountType === 'member' ? 'TeamMember' : 'User',
    });

    res.status(201).json({ form: serializeForm(copy) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to duplicate appointment form' });
  }
}

// ─── Availability & manual slots (builder side) ────────────────────────────

/**
 * @swagger
 * /api/appointment-forms/{id}/slots:
 *   get:
 *     summary: List upcoming manually-added one-off slots
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function listFormSlots(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await AppointmentForm.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Appointment form not found' }); return; }
    const slots = await AppointmentSlot.find({ appointmentFormId: form._id, source: 'manual', startAt: { $gte: new Date() } })
      .sort({ startAt: 1 }).lean();
    res.json({ slots });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to list slots' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/{id}/slots:
 *   post:
 *     summary: Add a manual one-off slot
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function addFormSlot(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await AppointmentForm.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Appointment form not found' }); return; }

    const { startAt, endAt } = req.body;
    if (!startAt || !endAt) { res.status(400).json({ message: 'startAt and endAt are required' }); return; }

    const slot = await AppointmentSlot.create({
      appointmentFormId: form._id, workspaceId, source: 'manual',
      startAt: new Date(startAt), endAt: new Date(endAt), isBooked: false,
    });
    res.status(201).json({ slot });
  } catch (err: any) {
    if (err.code === 11000) { res.status(409).json({ message: 'A slot already exists at that time' }); return; }
    res.status(500).json({ message: err.message || 'Failed to add slot' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/{id}/slots/{slotId}:
 *   delete:
 *     summary: Delete an unbooked manual slot
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function deleteFormSlot(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const slot = await AppointmentSlot.findOneAndDelete({
      _id: req.params.slotId, appointmentFormId: req.params.id, workspaceId, isBooked: false,
    });
    if (!slot) { res.status(404).json({ message: 'Slot not found or already booked' }); return; }
    res.json({ message: 'Slot deleted' });
  } catch {
    res.status(400).json({ message: 'Invalid slot id' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/{id}/availability:
 *   get:
 *     summary: Get currently-open slots (used by the Reschedule dialog)
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function getFormAvailabilityAuth(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const form = await AppointmentForm.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } }).lean();
    if (!form) { res.status(404).json({ message: 'Appointment form not found' }); return; }
    const slots = await computeOpenSlots(form);
    res.json({ slots });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load availability' });
  }
}

// ─── Submissions (bookings — authenticated) ─────────────────────────────────

/**
 * @swagger
 * /api/appointment-forms/submissions:
 *   get:
 *     summary: List bookings across all appointment forms in the workspace (or one form via ?appointmentFormId=)
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: appointmentFormId
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Matches against booking name, email, or form name (case-insensitive)
 *       - in: query
 *         name: dateFrom
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: dateTo
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 */
export async function listSubmissions(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { appointmentFormId, search, dateFrom, dateTo } = req.query as Record<string, string>;

    const pageNum = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));

    const filter: any = { workspaceId, isDeleted: { $ne: true } };
    if (appointmentFormId) filter.appointmentFormId = appointmentFormId;

    // Date range filter on submittedAt. dateTo is bumped to end-of-day so a
    // date like "2026-08-14" also includes bookings made later that day.
    if (dateFrom || dateTo) {
      filter.submittedAt = {};
      if (dateFrom) filter.submittedAt.$gte = new Date(dateFrom);
      if (dateTo) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        filter.submittedAt.$lte = end;
      }
    }

    // Name/email live inside the booking's dynamic `data` blob, keyed by
    // each form's own field ids — same reasoning as forms.ts listSubmissions:
    // we pull a generously-capped batch that already matches
    // appointmentFormId/date at the DB level, shape it, then filter +
    // paginate by search term in application code.
    const submissions = await AppointmentSubmission.find(filter)
      .sort({ submittedAt: -1 })
      .limit(2000)
      .populate('appointmentFormId', 'name fields')
      .lean();

    const shaped = submissions.map((s: any) => {
      const fields: IAppointmentFormField[] = s.appointmentFormId?.fields || [];
      const emailField = fields.find(f => f.type === 'email');
      const nameField =
        fields.find((f: any) => /name/i.test(f.label || '') && f.type === 'text') ||
        fields.find((f: any) => f.type === 'text');
      const sortedFields = [...fields].sort((a: any, b: any) => a.order - b.order);

      return {
        _id:         s._id,
        formId:      s.appointmentFormId?._id,
        formName:    s.appointmentFormId?.name || 'Deleted form',
        name:        (nameField && s.data?.[nameField.id]) || '—',
        email:       (emailField && s.data?.[emailField.id]) || '—',
        data:        s.data,
        formFields:  sortedFields,
        bookedSlot:  s.bookedSlot || null,
        cancelled:   s.cancelled || false,
        source:      s.source,
        utmSource:   s.utmSource,
        utmMedium:   s.utmMedium,
        utmCampaign: s.utmCampaign,
        submittedAt: s.submittedAt,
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
    res.status(500).json({ message: err.message || 'Failed to list bookings' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/submissions/{id}:
 *   delete:
 *     summary: Soft-delete a single booking (owner only)
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function deleteSubmission(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const sub = await AppointmentSubmission.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!sub) { res.status(404).json({ message: 'Submission not found' }); return; }
    await AppointmentForm.findByIdAndUpdate(sub.appointmentFormId, { $inc: { 'stats.submissions': -1 } });
    res.json({ message: 'Booking deleted' });
  } catch {
    res.status(400).json({ message: 'Invalid submission id' });
  }
}

/** Delete several bookings at once. Ids from another workspace, or already deleted, are skipped. */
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
      const sub = await AppointmentSubmission.findOneAndUpdate(
        { _id: id, workspaceId, isDeleted: { $ne: true } },
        { $set: { isDeleted: true, deletedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!sub) continue;
      deletedIds.push(id);
      const formKey = String(sub.appointmentFormId);
      perForm.set(formKey, (perForm.get(formKey) || 0) + 1);
    }
    for (const [formId, n] of perForm) {
      await AppointmentForm.findByIdAndUpdate(formId, { $inc: { 'stats.submissions': -n } });
    }
    res.json({ message: `${deletedIds.length} booking(s) deleted`, deleted: deletedIds.length, deletedIds });
  } catch (err) {
    console.error('[appointment-forms/bulkDeleteSubmissions]', err);
    res.status(500).json({ message: 'Could not delete the bookings' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/submissions/{id}/cancel:
 *   post:
 *     summary: Cancel a booking — releases the slot back into the pool
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function cancelBooking(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const submission = await AppointmentSubmission.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!submission) { res.status(404).json({ message: 'Submission not found' }); return; }
    if (submission.cancelled) { res.status(400).json({ message: 'Already cancelled' }); return; }

    await releaseSlot(submission);
    submission.cancelled = true;
    await submission.save();

    res.json({ message: 'Booking cancelled' });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to cancel booking' });
  }
}

/**
 * @swagger
 * /api/appointment-forms/submissions/{id}/reschedule:
 *   post:
 *     summary: Move a booking to a new open slot — old slot is released, visitor is re-notified
 *     tags: [Appointment Forms]
 *     security: [{ bearerAuth: [] }]
 */
export async function rescheduleBooking(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const submission = await AppointmentSubmission.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!submission) { res.status(404).json({ message: 'Submission not found' }); return; }

    const { selectedSlot } = req.body;
    if (!selectedSlot?.startAt || !selectedSlot?.endAt) { res.status(400).json({ message: 'Please choose a new time' }); return; }

    const startAt = new Date(selectedSlot.startAt);
    const endAt = new Date(selectedSlot.endAt);
    let newBookedSlot: { startAt: Date; endAt: Date };

    if (selectedSlot.source === 'manual' && selectedSlot.slotId) {
      const claimed = await AppointmentSlot.findOneAndUpdate(
        { _id: selectedSlot.slotId, appointmentFormId: submission.appointmentFormId, isBooked: false },
        { $set: { isBooked: true, submissionId: submission._id } },
        { returnDocument: 'after' }
      );
      if (!claimed) { res.status(409).json({ message: 'That slot was just booked — please pick another.' }); return; }
      newBookedSlot = { startAt: claimed.startAt, endAt: claimed.endAt };
    } else {
      try {
        const created = await AppointmentSlot.create({
          appointmentFormId: submission.appointmentFormId, workspaceId, startAt, endAt, source: 'recurring', isBooked: true, submissionId: submission._id,
        });
        newBookedSlot = { startAt: created.startAt, endAt: created.endAt };
      } catch (e: any) {
        if (e.code === 11000) { res.status(409).json({ message: 'That slot was just booked — please pick another.' }); return; }
        throw e;
      }
    }

    await releaseSlot(submission);
    submission.bookedSlot = newBookedSlot;
    submission.bookedAt = new Date(); // re-arms the reminders for the new time
    submission.cancelled = false;
    await submission.save();

    res.json({ message: 'Rescheduled', bookedSlot: newBookedSlot });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to reschedule' });
  }
}

// ─── Public / embeddable endpoints (NO auth) ───────────────────────────────

/**
 * @swagger
 * /api/public/appointment-forms/{id}:
 *   get:
 *     summary: Fetch a published appointment form's config for rendering (also counts a view)
 *     tags: [Public Appointment Forms]
 */
export async function getPublicAppointmentForm(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(404).json({ message: 'Form not found' });
      return;
    }
    const form = await AppointmentForm.findOneAndUpdate(
      { _id: req.params.id, status: 'published', isDeleted: { $ne: true } },
      { $inc: { 'stats.views': 1 } },
      { returnDocument: 'after' }
    ).lean();

    if (!form) { res.status(404).json({ message: 'Form not found or not published' }); return; }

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
 * /api/public/appointment-forms/{id}/slots:
 *   get:
 *     summary: Get open bookable slots for a published appointment form
 *     tags: [Public Appointment Forms]
 */
export async function getPublicFormSlots(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Form not found' }); return; }
    const form = await AppointmentForm.findOne({ _id: req.params.id, status: 'published', isDeleted: { $ne: true } }).lean();
    if (!form) { res.status(404).json({ message: 'Form not found or not published' }); return; }

    const slots = await computeOpenSlots(form);
    res.json({ slots, slotDurationMinutes: (form.availability as any)?.slotDurationMinutes, timezone: (form.availability as any)?.timezone });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load availability' });
  }
}

/**
 * @swagger
 * /api/public/appointment-forms/{id}/submit:
 *   post:
 *     summary: Book a slot on a published appointment form from any embedding website
 *     tags: [Public Appointment Forms]
 */
export async function submitPublic(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      res.status(404).json({ message: 'Form not found' });
      return;
    }
    const form = await AppointmentForm.findOne({ _id: req.params.id, status: 'published', isDeleted: { $ne: true } });
    if (!form) { res.status(404).json({ message: 'Form not found or not published' }); return; }

    const { data, source, utmSource, utmMedium, utmCampaign, selectedSlot } = req.body;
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
    // leads/deals/clients. Optional-aware: only checked when a number was given.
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

    if (!selectedSlot?.startAt || !selectedSlot?.endAt) {
      res.status(400).json({ message: 'Please select an available time slot' });
      return;
    }

    const startAt = new Date(selectedSlot.startAt);
    const endAt = new Date(selectedSlot.endAt);
    let bookedSlot: { startAt: Date; endAt: Date };

    if (selectedSlot.source === 'manual' && selectedSlot.slotId) {
      // Manual slot already exists — atomically flip it from open to booked.
      const claimed = await AppointmentSlot.findOneAndUpdate(
        { _id: selectedSlot.slotId, appointmentFormId: form._id, isBooked: false },
        { $set: { isBooked: true } },
        { returnDocument: 'after' }
      );
      if (!claimed) { res.status(409).json({ message: 'That slot was just booked by someone else — please pick another.' }); return; }
      bookedSlot = { startAt: claimed.startAt, endAt: claimed.endAt };
    } else {
      // Recurring slot — materialize it for the first time. The unique
      // {appointmentFormId, startAt} index rejects a second concurrent
      // booking of the same occurrence with a duplicate-key error (code 11000).
      try {
        const created = await AppointmentSlot.create({
          appointmentFormId: form._id, workspaceId: form.workspaceId,
          startAt, endAt, source: 'recurring', isBooked: true,
        });
        bookedSlot = { startAt: created.startAt, endAt: created.endAt };
      } catch (e: any) {
        if (e.code === 11000) { res.status(409).json({ message: 'That slot was just booked by someone else — please pick another.' }); return; }
        throw e;
      }
    }

    const submission = await AppointmentSubmission.create({
      appointmentFormId: form._id,
      workspaceId: form.workspaceId,
      data,
      bookedSlot,
      source: source || '',
      utmSource: utmSource || '',
      utmMedium: utmMedium || '',
      utmCampaign: utmCampaign || '',
    });

    await AppointmentSlot.updateOne({ appointmentFormId: form._id, startAt: bookedSlot.startAt }, { $set: { submissionId: submission._id } });

await AppointmentForm.updateOne(
  { _id: form._id },
  { $inc: { 'stats.submissions': 1 } }
);


    await createActivityNotification({
      workspaceId: String(form.workspaceId),
      baseRecipientIds: [String(form.creatorId)],
      module: 'appointmentForm',
      entityId: String(form._id),
      event: 'booking-received',
      title: 'New appointment booked',
      message: `${form.name} received a new booking`,
     link: `/dashboard/appointments/forms?openId=${form._id}&tab=submissions`,
    });

    // Booking confirmation email to the person who booked — only if the
    // submission has an email address and the owner hasn't switched this row
    // off. Charged to the workspace's email credits. Never throws.
    void queueSubmitterConfirmation({
      kind: 'appointment',
      workspaceId: form.workspaceId,
      submissionId: submission._id as any,
      formId: form._id as any,
      formName: form.title || form.name,
      fields: form.fields,
      data,
      submittedAt: submission.submittedAt,
      bookedSlot,
      timezone: (form.availability as any)?.timezone,
    });

    // Only when the workspace switched auto-convert on; runs after the reply.
    void autoConvert(String(form.workspaceId), form.title || form.name, (manager) =>
      convertOneSubmission(String(submission._id), String(form.workspaceId), null, null, manager));

    res.status(201).json({ message: 'Booked', successMessage: form.design.successMessage });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to book appointment' });
  }
}