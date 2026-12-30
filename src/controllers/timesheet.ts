import { Request, Response } from 'express';
import mongoose from 'mongoose';
import TimesheetEntry from '../models/TimesheetEntry';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { sendErrorResponse } from '../utils/errorResponse';
import { isOwnerOrAdmin } from '../utils/projectVisibility';
import { beginCsv } from '../utils/csv';
import { resolveReviewer } from '../services/timeReview';
import { currentActor, resolveActorName } from '../services/projectHelpers';
import { createActivityNotification } from '../services/notificationService';
import { istDateKey } from '../utils/istDate';

const MAX_RANGE_DAYS = 31;
const EDITABLE = ['draft', 'rejected'];

/** Own-entry queries: workspace AND owner, taken from the token only. */
const mine = (req: Request): Record<string, any> => ({ workspaceId: (req as any).workspaceId, ownerId: currentActor(req).id, isDeleted: false });
const refuse = (res: Response, status: number, message: string, extra: Record<string, unknown> = {}) => { res.status(status).json({ message, ...extra }); };
const notFound = (res: Response) => refuse(res, 404, 'Timesheet entry not found');
const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

function validDateKey(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Days from..to inclusive, or null when the range is unusable. */
function daysBetween(from: unknown, to: unknown): string[] | null {
  if (!validDateKey(from) || !validDateKey(to) || from > to) return null;
  const days: string[] = [];
  const cursor = new Date(`${from}T00:00:00.000Z`);
  while (days.length <= MAX_RANGE_DAYS) {
    const key = cursor.toISOString().slice(0, 10);
    if (key > to) return days;
    days.push(key);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return null;
}
const badRange = (res: Response) => refuse(res, 400, `from and to are required (YYYY-MM-DD), at most ${MAX_RANGE_DAYS} days`);

/** Validates date / minutes / description / notes. Returns null after answering with an error. */
function readFields(req: Request, res: Response, partial: boolean): Record<string, any> | null {
  const { dateKey, minutes, description, notes } = req.body ?? {};
  const out: Record<string, any> = {};
  const bad = (field: string, message: string) => { refuse(res, 400, message, { field }); return null; };
  if (!partial || dateKey !== undefined) {
    if (!validDateKey(dateKey)) return bad('dateKey', 'Date must be YYYY-MM-DD');
    if (dateKey > istDateKey(new Date())) return bad('dateKey', 'You cannot fill in a future date');
    out.dateKey = dateKey;
  }
  if (!partial || minutes !== undefined) {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return bad('minutes', 'Time must be between 1 minute and 24 hours');
    out.minutes = minutes;
  }
  if (!partial || description !== undefined) {
    const text = typeof description === 'string' ? description.trim() : '';
    if (!text || text.length > 1000) return bad('description', 'Say what you worked on (up to 1000 characters)');
    out.description = text;
  }
  if (notes !== undefined) {
    if (typeof notes !== 'string' || notes.trim().length > 2000) return bad('notes', 'Notes can be up to 2000 characters');
    out.notes = notes.trim();
  }
  return out;
}

/** A day holds 24 hours at most. */
async function overDay(req: Request, res: Response, dateKey: string, minutes: number, excludeId?: unknown): Promise<boolean> {
  const filter: Record<string, any> = { ...mine(req), dateKey };
  if (excludeId) filter._id = { $ne: excludeId };
  const rows = await TimesheetEntry.find(filter).select('minutes').lean();
  if (rows.reduce((sum, r) => sum + r.minutes, minutes) <= 1440) return false;
  refuse(res, 422, 'That day would have more than 24 hours', { code: 'DAY_FULL', field: 'minutes' });
  return true;
}

/** id → name, for people who may be the owner (User) or a team member. */
async function namesOf(ids: unknown[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(Boolean).map(String))];
  if (!wanted.length) return new Map();
  const [users, members] = await Promise.all([
    User.find({ _id: { $in: wanted } }).select('name').lean(),
    TeamMember.find({ _id: { $in: wanted } }).select('name').lean(),
  ]);
  return new Map([...users, ...members].map((p: any) => [String(p._id), p.name]));
}

interface Reviewer { id: string; model: 'User' | 'TeamMember'; name: string; label: string }

/**
 * Who the caller may send their timesheet to. A member: their reporting manager,
 * the owner or an Admin. The owner has nobody above them, so any active team
 * member they pick. Nobody can pick themselves.
 */
async function reviewerOptions(req: Request): Promise<{ reviewers: Reviewer[]; defaultId: string | null }> {
  const workspaceId = (req as any).workspaceId;
  const me = String(currentActor(req).id);
  const isOwner = (req as any).accountType !== 'member';
  const team: any[] = await TeamMember.find({ invitedBy: workspaceId, status: 'active', isDeleted: false, _id: { $ne: me } } as Record<string, any>)
    .select('name role').populate('role', 'name accessLevel').sort({ name: 1 }).lean();
  const isAdmin = (m: any) => m.role?.accessLevel === 'Admin';
  const asReviewer = (m: any, label: string): Reviewer => ({ id: String(m._id), model: 'TeamMember', name: m.name, label });

  if (isOwner) {
    const admins = team.filter(isAdmin);
    const reviewers = [...admins, ...team.filter((m) => !isAdmin(m))].map((m) => asReviewer(m, m.role?.name || 'Team member'));
    // Preselect only when there is no real choice to make.
    const defaultId = reviewers.length === 1 ? reviewers[0].id : admins.length === 1 ? String(admins[0]._id) : null;
    return { reviewers, defaultId };
  }

  const reviewers: Reviewer[] = [];
  const manager = await resolveReviewer(workspaceId, me, 'TeamMember');
  const managerMember = manager.model === 'TeamMember' ? team.find((m) => String(m._id) === String(manager.id)) : null;
  if (managerMember) reviewers.push(asReviewer(managerMember, 'Your manager'));
  const owner: any = await User.findById(workspaceId).select('name').lean();
  if (owner) reviewers.push({ id: String(workspaceId), model: 'User', name: owner.name, label: manager.model === 'User' ? 'Your manager (owner)' : 'Owner' });
  for (const m of team.filter(isAdmin)) {
    if (!reviewers.some((r) => r.id === String(m._id))) reviewers.push(asReviewer(m, 'Admin'));
  }
  return { reviewers, defaultId: reviewers[0]?.id ?? null };
}

export async function getReviewers(req: Request, res: Response): Promise<void> {
  try {
    res.json(await reviewerOptions(req));
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/reviewers]');
  }
}

export async function getTimesheet(req: Request, res: Response): Promise<void> {
  try {
    const days = daysBetween(req.query.from, req.query.to);
    if (!days) return badRange(res);
    const entries = await TimesheetEntry.find({ ...mine(req), dateKey: { $gte: days[0], $lte: days[days.length - 1] } })
      .sort({ dateKey: 1, createdAt: 1 }).lean();
    const dayTotals: Record<string, number> = Object.fromEntries(days.map((d) => [d, 0]));
    for (const e of entries) dayTotals[e.dateKey] += e.minutes;
    const names = await namesOf(entries.map((e) => e.reviewedBy || e.reviewerId));
    // Who has it now, or who decided. Older owner entries approved themselves.
    const described = entries.map((e) => {
      const by = e.status === 'submitted' ? e.reviewerId : e.reviewedBy;
      const autoApproved = e.status === 'approved' && String(e.reviewedBy) === String(e.ownerId);
      return { ...e, autoApproved, reviewerName: by && !autoApproved ? names.get(String(by)) || null : null };
    });
    res.json({
      from: days[0], to: days[days.length - 1], days, entries: described, dayTotals,
      totalMinutes: entries.reduce((sum, e) => sum + e.minutes, 0),
      submittable: entries.some((e) => EDITABLE.includes(e.status)),
    });
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/get]');
  }
}

export async function createEntry(req: Request, res: Response): Promise<void> {
  try {
    const fields = readFields(req, res, false);
    if (!fields || await overDay(req, res, fields.dateKey, fields.minutes)) return;
    const entry = await TimesheetEntry.create({ ...fields, ...mine(req), ownerModel: currentActor(req).model });
    res.status(201).json({ entry });
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/create]');
  }
}

export async function updateEntry(req: Request, res: Response): Promise<void> {
  try {
    const entry = await TimesheetEntry.findOne({ ...mine(req), _id: req.params.id } as Record<string, any>);
    if (!entry) return notFound(res);
    if (!EDITABLE.includes(entry.status)) return refuse(res, 422, `A ${entry.status} entry cannot be changed`, { code: 'ENTRY_LOCKED' });
    const fields = readFields(req, res, true);
    if (!fields || await overDay(req, res, fields.dateKey ?? entry.dateKey, fields.minutes ?? entry.minutes, entry._id)) return;
    // A sent-back entry that has been edited is a draft again.
    const saved = await TimesheetEntry.findOneAndUpdate(
      { _id: entry._id, status: { $in: EDITABLE } } as Record<string, any>,
      { $set: { ...fields, status: 'draft', reviewNote: null } },
      { returnDocument: 'after' },
    );
    if (!saved) return refuse(res, 422, 'This entry has just been submitted', { code: 'ENTRY_LOCKED' });
    res.json({ entry: saved });
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/update]');
  }
}

export async function deleteEntry(req: Request, res: Response): Promise<void> {
  try {
    const gone = await TimesheetEntry.findOneAndUpdate(
      { ...mine(req), _id: req.params.id, status: { $in: EDITABLE } } as Record<string, any>,
      { isDeleted: true, deletedAt: new Date() },
      { returnDocument: 'after' },
    );
    if (gone) { res.json({ ok: true }); return; }
    if (await TimesheetEntry.exists({ ...mine(req), _id: req.params.id } as Record<string, any>)) return refuse(res, 422, 'Submitted or approved entries cannot be deleted', { code: 'ENTRY_LOCKED' });
    notFound(res);
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/delete]');
  }
}

/** Sends the drafts (and sent-back entries) of a period to the reviewer the person picked. Nothing approves itself. */
export async function submitEntries(req: Request, res: Response): Promise<void> {
  try {
    const days = daysBetween(req.body?.from, req.body?.to);
    if (!days) return badRange(res);
    const workspaceId = (req as any).workspaceId;
    const actor = currentActor(req);
    const { reviewers, defaultId } = await reviewerOptions(req);
    if (!reviewers.length) return refuse(res, 422, 'There is nobody to review this yet. Add a team member first.', { code: 'NO_REVIEWER' });
    const chosen = req.body?.reviewerId || defaultId;
    if (!chosen) return refuse(res, 422, 'Choose who should review it', { code: 'REVIEWER_REQUIRED', field: 'reviewerId' });
    const reviewer = reviewers.find((r) => r.id === String(chosen));
    if (!reviewer) return refuse(res, 400, 'That person cannot review your timesheet', { field: 'reviewerId' });

    const filter: Record<string, any> = { ...mine(req), dateKey: { $gte: days[0], $lte: days[days.length - 1] }, status: { $in: EDITABLE } };
    const { modifiedCount } = await TimesheetEntry.updateMany(filter, {
      status: 'submitted',
      submittedAt: new Date(),
      reviewerId: reviewer.id,
      reviewerModel: reviewer.model,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
    });
    if (!modifiedCount) return refuse(res, 422, 'Nothing to submit in this period', { code: 'NOTHING_TO_SUBMIT' });

    const name = await resolveActorName(actor.id, actor.model);
    await createActivityNotification({
      workspaceId,
      actorId: String(actor.id),
      baseRecipientIds: [reviewer.id],
      event: 'utility_timesheet_submitted',
      title: 'Timesheet waiting for your approval',
      message: `${name} submitted their timesheet for ${days[0]} to ${days[days.length - 1]}`,
      link: '/dashboard/utility/timesheet/approvals',
    });
    res.json({ submitted: modifiedCount, status: 'submitted', reviewerName: reviewer.name });
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/submit]');
  }
}

/** What the caller may review: the owner and Admins everyone's, others only what is addressed to them. Never their own. */
async function reviewScope(req: Request): Promise<Record<string, any>> {
  const me = currentActor(req).id;
  const scope: Record<string, any> = { workspaceId: (req as any).workspaceId, isDeleted: false, ownerId: { $ne: me } };
  if (!(await isOwnerOrAdmin(req))) scope.reviewerId = me;
  return scope;
}

export async function reviewSummary(req: Request, res: Response): Promise<void> {
  try {
    const scope = await reviewScope(req);
    const [admin, waiting, any] = await Promise.all([
      isOwnerOrAdmin(req),
      TimesheetEntry.countDocuments({ ...scope, status: 'submitted' }),
      TimesheetEntry.exists({ ...scope, status: { $ne: 'draft' } }),
    ]);
    res.json({ waiting, canReview: admin || Boolean(any) });
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/reviewSummary]');
  }
}

export async function reviewList(req: Request, res: Response): Promise<void> {
  try {
    const status = String(req.query.status || 'submitted');
    if (!['submitted', 'approved', 'rejected'].includes(status)) return refuse(res, 400, 'status must be submitted, approved or rejected');
    const entries = await TimesheetEntry.find({ ...(await reviewScope(req)), status } as Record<string, any>)
      .sort({ dateKey: -1, createdAt: -1 }).limit(500).lean();
    const names = await namesOf(entries.map((e) => e.ownerId));
    res.json({ entries: entries.map((e) => ({ ...e, person: { _id: e.ownerId, name: names.get(String(e.ownerId)) || 'Unknown' } })) });
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/review]');
  }
}

/** PATCH /api/timesheet/review  { ids, decision: 'approved'|'rejected', note? } */
export async function decide(req: Request, res: Response): Promise<void> {
  try {
    const { ids, decision } = req.body ?? {};
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : '';
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every((id) => mongoose.isValidObjectId(id))) return refuse(res, 400, 'ids is required');
    if (decision !== 'approved' && decision !== 'rejected') return refuse(res, 400, "decision must be 'approved' or 'rejected'");
    if (decision === 'rejected' && !note) return refuse(res, 400, 'Say what needs fixing', { field: 'note' });

    const actor = currentActor(req);
    const filter: Record<string, any> = { ...(await reviewScope(req)), _id: { $in: ids }, status: 'submitted' };
    const targets = await TimesheetEntry.find(filter).select('_id ownerId').lean();
    if (!targets.length) return refuse(res, 404, 'Nothing waiting for your decision');
    const { modifiedCount } = await TimesheetEntry.updateMany(
      { _id: { $in: targets.map((t) => t._id) }, status: 'submitted' },
      { status: decision, reviewedBy: actor.id, reviewedAt: new Date(), reviewNote: note || null },
    );

    for (const ownerId of new Set(targets.map((t) => String(t.ownerId)))) {
      await createActivityNotification({
        workspaceId: (req as any).workspaceId,
        actorId: String(actor.id),
        baseRecipientIds: [ownerId],
        event: `utility_timesheet_${decision}`,
        title: decision === 'approved' ? 'Timesheet approved' : 'Timesheet sent back',
        message: decision === 'approved' ? 'Your timesheet was approved' : `Your timesheet was sent back: ${note}`,
        link: '/dashboard/utility/timesheet',
      });
    }
    res.json({ updated: modifiedCount });
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/decide]');
  }
}

export async function exportTimesheet(req: Request, res: Response): Promise<void> {
  try {
    const days = daysBetween(req.query.from, req.query.to);
    if (!days) return badRange(res);
    const entries = await TimesheetEntry.find({ ...mine(req), dateKey: { $gte: days[0], $lte: days[days.length - 1] } })
      .sort({ dateKey: 1, createdAt: 1 }).lean();
    const write = beginCsv(res, { filename: `timesheet-${days[0]}.csv`, headers: ['Date', 'Hours', 'Work done', 'Notes', 'Status'] });
    for (const e of entries) write([e.dateKey, hours(e.minutes), e.description, e.notes || '', e.status]);
    res.end();
  } catch (err) {
    sendErrorResponse(res, err, '[timesheet/export]');
  }
}
