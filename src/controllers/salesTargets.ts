import { Request, Response } from 'express';
import TeamMember from '../models/TeamMember';
import EmployeeTeam from '../models/EmployeeTeam';
import User from '../models/User';
import { createActivityNotification } from '../services/notificationService';
import { modulePermission } from '../middleware/auth';
import { SalesTarget } from '../models/SalesTargets';
import { context, Context, fail, objectId, management, wholeTarget, resolveAssignment, resolvePerson, visiblePerson } from '../services/salesTargetAccess';
import { targetFields, calendarDate } from '../utils/salesTargetValidation';
import { measurements } from '../services/salesTargetMetrics';
import { METRICS, isRateMetric, isCountMetric, safeCsv, validateAllocations } from '../utils/salesTargetCalculations';
import { getReportingSubtreeIds } from '../utils/recordVisibility';
import { formatInTimeZone } from 'date-fns-tz';
const handle = (fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
  try { await fn(req, res); } catch (e: any) {
    const status = e.status || (['ValidationError', 'CastError'].includes(e.name) ? 400 : 500);
    if (status >= 500) console.error('[salesTargets]', e);
    res.status(status).json({ message: status >= 500 ? 'Sales data could not be processed. Please try again.' : e.message });
  }
};


function historyData(d: any) {
  const { history, metrics, finalMetrics, ...snapshot } = d;
  return snapshot;
}
function entry(c: Context, action: string, before: any, after: any, version: number) {
  return { actorId: c.actorId, action, at: new Date(), version, before: before ? historyData(before) : null, after: after ? historyData(after) : null };
}
async function notify(c: Context, ids: string[], event: string, title: string, name: string) {
  try { await createActivityNotification({ workspaceId: c.workspaceId, actorId: c.actorId,
    baseRecipientIds: ids, event, title, message: name, link: '/dashboard/sales-targets' }); }
  catch (e) { console.error('[salesTargets/notification]', e); }
}
async function notifyTarget(c: Context, target: any, event: string, title: string, allocationOnly = false) {
  try {
    const people = allocationOnly ? target.allocations : target.participants;
    const ids = people.filter((p: any) => p.ownerModel === 'TeamMember').map((p: any) => p.ownerId);
    const members = ids.length ? await TeamMember.find({
      _id: { $in: ids }, invitedBy: c.workspaceId, isDeleted: { $ne: true }, status: { $nin: ['suspended', 'archived'] },
    }).select('_id permissions role').populate('role', 'accessLevel').lean() : [];
    const recipients = people.some((p: any) => p.ownerModel === 'User') ? [c.workspaceId] : [];
    for (const member of members) {
      const id = String(member._id);
      if (id === c.actorId) continue;
      const admin = (member.role as any)?.accessLevel === 'Admin';
      if (!admin && !modulePermission(member.permissions, 'salesTargets')?.permission.read) continue;
      const directlyVisible = target.ownerType === 'Team' || target.participants.length === 1
        || target.allocations?.some((a: any) => String(a.ownerId) === id && a.ownerModel === 'TeamMember');
      if (admin || directlyVisible || (target.ownerType !== 'Organization' && wholeTarget({ ...c, full: false, visibleIds: await getReportingSubtreeIds(id, c.workspaceId) }, target)))
        recipients.push(id);
    }
    await notify(c, recipients, event, title, target.name);
  } catch (e) { console.error('[salesTargets/notification recipients]', e); }
}
async function target(c: Context, id: any, manage = false) {
  const t = await SalesTarget.findOne({ _id: objectId(String(id)), workspaceId: c.workspaceId, isDeleted: false }).lean();
  if (!t) fail('Target not found', 404);
  if (manage && !wholeTarget(c, t)) fail('Target is outside your reporting scope', 403);
  return t;
}
function expectedVersion(body: any, version: number) {
  if (Number(body.version) !== version) fail('This record changed. Refresh it before saving.', 409);
}
async function saveTarget(c: Context, before: any, patch: any, action: string) {
  const version = before.version + 1;
  const after = { ...before, ...patch, version };
  const saved = await SalesTarget.findOneAndUpdate({ _id: before._id, workspaceId: c.workspaceId, version: before.version, isDeleted: false,
    'finalMetrics.capturedAt': before.finalMetrics?.capturedAt ?? null },
    { $set: { ...patch, version }, $push: { history: entry(c, action, before, after, version) } }, { returnDocument: 'after', runValidators: true }).select('-history').lean();
  if (!saved) fail('This target changed. Refresh before saving.', 409);
  return saved;
}
async function projectTargets(c: Context, rows: any[]) {
  const result: any[] = [];
  for (const row of rows) {
    const { history, ...t } = row;
    if (wholeTarget(c, t)) { result.push({ ...t, allocationView: false }); continue; }
    if (t.ownerType === 'Team' && t.participants.some((p: any) => p.ownerModel === 'TeamMember' && String(p.ownerId) === c.actorId)) {
      result.push({ ...t, teamSummary: true, allocationView: false, allocations: [] });
    }
    for (const a of t.allocations) if (visiblePerson(c, a.ownerId, a.ownerModel)) {
      result.push({ _id: t._id, allocationId: a._id, name: t.name, description: t.description,
        ownerType: 'Individual', ownerId: a.ownerId, ownerModel: a.ownerModel, ownerName: a.ownerName,
        participants: [{ ownerId: a.ownerId, ownerModel: a.ownerModel, name: a.ownerName }],
        period: t.period, startDate: t.startDate, endDate: t.endDate, timezone: t.timezone,
        metric: t.metric, minimumDeals: t.minimumDeals, currency: t.currency, targetValue: a.value, status: t.status,
        version: t.version, allocationView: true, allocations: [], finalMetrics: t.finalMetrics, createdAt: t.createdAt, updatedAt: t.updatedAt });
    }
  }
  return result;
}
const storedTargetStatuses = ['Active', 'Paused', 'Completed'];
const calculatedTargetStatuses = ['Upcoming', 'On Track', 'At Risk', 'Below Target', 'Achieved', 'Insufficient Deals'];

async function listTargets(req: Request, c: Context) {
  const q = req.query as any;
  const filter: any = { workspaceId: c.workspaceId, isDeleted: false };
  if (q.status) {
    if (storedTargetStatuses.includes(q.status)) filter.status = q.status;
    else if (calculatedTargetStatuses.includes(q.status)) filter.status = 'Active';
    else fail('Invalid status filter');
  }
  if (q.metric) { if (!METRICS.some(m => m.key === q.metric)) fail('Invalid metric filter'); filter.metric = q.metric; }
  const ownerId = q.ownerId ? objectId(String(q.ownerId)) : null;
  if (ownerId && !visiblePerson(c, ownerId, 'TeamMember')) fail('Owner outside scope', 403);
  if (ownerId) filter['participants.ownerId'] = ownerId;
  const from = q.from ? calendarDate(q.from) : null;
  const to = q.to ? calendarDate(q.to) : null;
  if (from && to && from > to) fail('End filter date must follow start filter date');
  const localDay = (field: string) => ({
    $dateToString: { format: '%Y-%m-%d', date: field, timezone: { $ifNull: ['$timezone', 'Asia/Kolkata'] } },
  });
  const overlap = [];
  if (from) overlap.push({ $gte: [localDay('$endDate'), from] });
  if (to) overlap.push({ $lte: [localDay('$startDate'), to] });
  if (overlap.length) filter.$expr = { $and: overlap };
  if (!c.full) filter.$or = [{ 'participants.ownerId': { $in: c.visibleIds } }, { 'allocations.ownerId': { $in: c.visibleIds } }];
  const rows = await SalesTarget.find(filter).select('-history').sort({ createdAt: -1, _id: -1 }).lean();
  const projected = await projectTargets(c, rows);
  const search = String(q.q || '').trim().slice(0, 150).toLowerCase();
  return projected.filter(t =>
    (!ownerId || t.participants.some((p: any) => String(p.ownerId) === ownerId)) &&
    (!search || [t.name, t.description, t.ownerName].some(value => String(value || '').toLowerCase().includes(search))));

}
export const getOptions = handle(async (req, res) => {
  const c = await context(req);
  const memberFilter: any = { invitedBy: c.workspaceId, isDeleted: { $ne: true }, status: { $nin: ['suspended', 'archived'] } };
  if (!c.full) memberFilter._id = { $in: c.visibleIds };
  const [members, teams, owner] = await Promise.all([
    TeamMember.find(memberFilter).select('_id name').lean(),
    EmployeeTeam.find({ workspaceId: c.workspaceId, isDeleted: false }).select('_id name members').lean(),
    User.findById(c.workspaceId).select('_id name currency').lean(),
  ]);
  const people = members.map(m => ({ _id: m._id, name: m.name, ownerModel: 'TeamMember' }));
  if (c.full && owner) people.unshift({ _id: owner._id as any, name: owner.name, ownerModel: 'User' });
  res.json({ people, teams: teams.filter(t => c.full || (t.members.length && t.members.every(id => c.visibleIds!.includes(String(id))))),
    workspaceId: c.workspaceId, workspaceName: owner?.name,
    currency: owner?.currency || 'INR', metrics: METRICS, fullAccess: c.full, canManage: c.manager,
    unsupported: ['Territory targets', 'Product/service filtering', 'Gross/net/recurring revenue', 'Orders/units', 'New customers', 'Calls/meetings/field visits', 'Lead conversion targets', 'Automatic fiscal-year periods', 'Scheduled achievement/at-risk reminders', 'Trend charts and advanced activity attribution'] });
});
async function matchCalculatedStatus(rows: any[], c: Context, currency: string, status: unknown) {
  if (typeof status !== 'string' || !calculatedTargetStatuses.includes(status)) return null;
  const matching = [];
  for (let i = 0; i < rows.length; i += 25) {
    const batch = await measurements(rows.slice(i, i + 25), c.workspaceId, currency);
    matching.push(...batch.filter(row => row.metrics.state === status));
  }
  return matching;
}

export const getTargets = handle(async (req, res) => {
  const c = await context(req), rows = await listTargets(req, c);
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 25)));
  const owner = await User.findById(c.workspaceId).select('currency').lean();
  const currency = owner?.currency || 'INR';
  const matches = await matchCalculatedStatus(rows, c, currency, req.query.status);
  const offset = (page - 1) * limit;
  const targets = matches ? matches.slice(offset, offset + limit) : await measurements(rows.slice(offset, offset + limit), c.workspaceId, currency);
  res.json({ targets, total: (matches || rows).length, page, limit });
});
export const getReports = handle(async (req, res) => {
  const c = await context(req), rows = await listTargets(req, c);
  const owner = await User.findById(c.workspaceId).select('currency').lean();
  const currency = owner?.currency || 'INR';
  const matches = await matchCalculatedStatus(rows, c, currency, req.query.status);
  const reportLimit = 200;
  if ((matches || rows).length > reportLimit) fail('Narrow report filters to at most 200 targets.', 422);
  const targets = matches || (await Promise.all(Array.from({ length: Math.ceil(rows.length / 25) }, (_, i) =>
    measurements(rows.slice(i * 25, (i + 1) * 25), c.workspaceId, currency)))).flat();
  if (req.query.format === 'csv') {
    const fields = ['Target', 'Owner', 'Metric', 'Currency', 'Start', 'End', 'Target value', 'Actual', 'Achievement %', 'Remaining', 'Forecast', 'State'];
    const lines = targets.map(t => [t.name, t.ownerName, t.metric, t.currency, formatInTimeZone(t.startDate, t.timezone || 'Asia/Kolkata', 'yyyy-MM-dd'), formatInTimeZone(t.endDate, t.timezone || 'Asia/Kolkata', 'yyyy-MM-dd'), t.targetValue, t.metrics.actual, t.metrics.achievement, t.metrics.remaining, t.metrics.forecast ?? '', t.metrics.state].map(safeCsv).join(','));
    res.type('text/csv').setHeader('Content-Disposition', 'attachment; filename="sales-targets.csv"');
    res.send('\uFEFF' + [fields.map(safeCsv).join(','), ...lines].join('\r\n')); return;
  }
  res.json({ targets, note: 'Each row is an independent target. Overlapping periods and group targets must not be summed. Forecast is available for won deal value targets only.' });
});
export const getTargetsIdHistory = handle(async (req, res) => {
  const c = await context(req), t = await target(c, req.params.id, true);
  res.json({ history: t.history.filter(h => c.full || [h.before, h.after].filter(Boolean).every(snapshot => wholeTarget(c, snapshot))) });
});
export const getTargetsId = handle(async (req, res) => {
  const c = await context(req), t = await target(c, req.params.id);
  const rows = await projectTargets(c, [t]);
  if (!rows.length) fail('Target not found', 404);
  const owner = await User.findById(c.workspaceId).select('currency').lean();
  res.json({ targets: await measurements(rows, c.workspaceId, owner?.currency || 'INR', c.actorId) });
});
export const postTargets = handle(async (req, res) => {
  const c = await context(req); management(c);
  const fields = targetFields(req.body), assignment = await resolveAssignment(c, req.body);
  const data = { ...fields, ...assignment, workspaceId: c.workspaceId, createdBy: c.actorId, version: 1 };
  const t = new SalesTarget({ ...data, history: [entry(c, 'created', null, data, 1)] });
  await t.save();
  await notifyTarget(c, t, 'sales.target.created', 'Sales target assigned');
  res.status(201).json({ target: historyData(t.toObject()) });
});
export const putTargetsId = handle(async (req, res) => {
  const c = await context(req); management(c);
  const t = await target(c, req.params.id, true); expectedVersion(req.body, t.version);
  const fields = targetFields(req.body);
  const sameAssignment = t.ownerType === req.body.ownerType && String(t.ownerId) === String(req.body.ownerId) && t.ownerModel === req.body.ownerModel;
  if (t.finalMetrics?.capturedAt && (!sameAssignment || fields.metric !== t.metric || fields.targetValue !== t.targetValue ||
    fields.minimumDeals !== (t.minimumDeals ?? 1) || fields.currency !== t.currency || fields.timezone !== t.timezone ||
    +fields.startDate !== +t.startDate || +fields.endDate! !== +t.endDate)) fail('Finalized target calculations cannot be changed. Duplicate this target to create a new one.', 409);
  const assignment = sameAssignment
    ? { ownerType: t.ownerType, ownerId: t.ownerId, ownerModel: t.ownerModel, ownerName: t.ownerName, participants: t.participants }
    : await resolveAssignment(c, req.body);
  if (t.allocations.length && (t.metric !== fields.metric || t.currency !== fields.currency || String(t.ownerId) !== String(assignment.ownerId) || t.ownerType !== assignment.ownerType)) fail('Remove allocations before changing metric, currency or owner');
  validateAllocations(t.allocations.map(a => ({ ...a, value: a.value })), fields.targetValue);
  if (t.allocations.length && isCountMetric(fields.metric) && t.allocations.some(a => !Number.isInteger(a.value))) fail('Count allocations must be whole numbers');
  const saved = await saveTarget(c, t, { ...fields, ...assignment }, 'updated');
  await notifyTarget(c, saved, 'sales.target.updated', 'Sales target updated');
  res.json({ target: saved });
});
export const postTargetsIdDuplicate = handle(async (req, res) => {
  const c = await context(req); management(c);
  const t = await target(c, req.params.id, true);
  if (!['Individual', 'Team'].includes(t.ownerType)) fail('Only Individual and Team targets can be duplicated');
  const { _id, createdAt, updatedAt, __v, history, finalMetrics, ...copy } = t;
  const data = { ...copy, name: `${t.name.slice(0, 140)} (copy)`, status: 'Paused', allocations: [], version: 1, createdBy: c.actorId };
  const saved = new SalesTarget({ ...data, history: [entry(c, 'duplicated', null, data, 1)] });
  await saved.save();
  res.status(201).json({ target: historyData(saved.toObject()) });
});
export const putTargetsIdAllocations = handle(async (req, res) => {
  const c = await context(req); management(c);
  const t = await target(c, req.params.id, true); expectedVersion(req.body, t.version);
  if (t.finalMetrics?.capturedAt) fail('Finalized target allocations cannot be changed', 409);
  if (t.ownerType === 'Individual' || isRateMetric(t.metric)) fail('Allocate group targets with additive metrics only');
  const raw = req.body.allocations;
  if (!Array.isArray(raw)) fail('Allocations must be an array');
  validateAllocations(raw, t.targetValue);
  const allocations = [];
  for (const row of raw) {
    const p = await resolvePerson(c, row.ownerId, row.ownerModel);
    if (!t.participants.some(a => String(a.ownerId) === p.ownerId && a.ownerModel === p.ownerModel)) fail('Allocation owner must belong to this target');
    if (isCountMetric(t.metric) && !Number.isInteger(row.value)) fail('Count allocations must be whole numbers');
    allocations.push({ ownerId: p.ownerId, ownerModel: p.ownerModel, ownerName: p.name, value: row.value });
  }
  const saved = await saveTarget(c, t, { allocations }, 'allocated');
  await notifyTarget(c, saved, 'sales.target.updated', 'Sales target allocation updated', true);
  res.json({ target: saved });
});
export const deleteTargetsId = handle(async (req, res) => {
  const c = await context(req); management(c);
  const t = await target(c, req.params.id, true); expectedVersion(req.body, t.version);
  await saveTarget(c, t, { isDeleted: true }, 'deleted'); res.json({ message: 'Target deleted; history retained' });
});

