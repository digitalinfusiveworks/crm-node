/** Geo-fencing settings (owner/Admin), the employee's location status, and the location report. */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Attendance from '../models/Attendance';
import AttendanceAttempt from '../models/AttendanceAttempt';
import { AuditLog } from '../models/AuditLog';
import Location from '../models/Location';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import WFHRequest from '../models/WFHRequest';
import { audit, loadPolicy, loadWfh, approvedPlaces, placesFor, resolveOffices } from '../services/geofenceService';
import { createActivityNotification } from '../services/notificationService';
import { sendErrorResponse } from '../utils/errorResponse';
import { resolveShift } from './shift';
import { ownerPerson } from '../services/selfApproval';
import { istDateKey, startOfISTDay, todayISTDate } from '../utils/istDate';
import { needsReview } from '../utils/dayRules';
import {
  accuracyMessage, evaluateAttendance, isValidPoint, needsLocation, readFix, readPolicy, POLICY_LIMITS, GEO_MESSAGES, type GeoPolicy,
} from '../utils/geofence';

const workspaceOf = (req: Request) => String((req as any).workspaceId);

/** Coordinates, address and radius from a request body; a string explains what is wrong. */
export function readPlace(body: any): { latitude: number; longitude: number; address: string } | string {
  if (!isValidPoint(body)) return 'Enter a valid latitude and longitude';
  return { latitude: body.latitude, longitude: body.longitude, address: String((body as any).address ?? '').trim().slice(0, 300) };
}

export function readRadius(value: unknown, key: keyof typeof POLICY_LIMITS): number | string {
  const [min, max] = POLICY_LIMITS[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value : `${key} must be a whole number from ${min} to ${max}`;
}

const branchesOf = (workspaceId: string) =>
  Location.find({ workspaceId, isDeleted: false }).select('name geo').sort({ name: 1 });

// GET /api/attendance/geofence/settings
export async function getGeoSettings(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = workspaceOf(req);
    const [{ policy, office }, locations] = await Promise.all([loadPolicy(workspaceId), branchesOf(workspaceId)]);
    res.json({ settings: { ...policy, office }, locations, mapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '' });
  } catch (err) { sendErrorResponse(res, err, '[geofence/getSettings]'); }
}

// PUT /api/attendance/geofence/settings
export async function updateGeoSettings(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = workspaceOf(req);
    const body = req.body ?? {};
    const owner: any = await User.findById(workspaceId).select('geofencing');
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }

    const before = owner.geofencing?.toObject?.() ?? owner.geofencing ?? null;
    const current = readPolicy(before);
    const next: any = { ...current, office: before?.office ?? null };

    for (const key of Object.keys(POLICY_LIMITS) as Array<keyof typeof POLICY_LIMITS>) {
      if (body[key] === undefined) continue;
      const value = readRadius(body[key], key);
      if (typeof value === 'string') { res.status(400).json({ message: value }); return; }
      next[key] = value;
    }
    for (const key of ['officeEnabled', 'wfhEnabled'] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') { res.status(400).json({ message: `${key} must be true or false` }); return; }
        next[key] = body[key];
      }
    }
    if (body.office !== undefined) {
      if (body.office === null) next.office = null;
      else {
        const place = readPlace(body.office);
        if (typeof place === 'string') { res.status(400).json({ message: place }); return; }
        next.office = place;
      }
    }
    if (next.officeEnabled && !next.office) {
      const branch = (await branchesOf(workspaceId)).some((l: any) => isValidPoint(l.geo));
      if (!branch) {
        res.status(400).json({ code: 'OFFICE_NOT_CONFIGURED', message: 'Set an office location before turning on Office Geo-Fencing' });
        return;
      }
    }

    next.version = current.version + 1;
    next.updatedAt = new Date();
    next.updatedBy = (req as any).userId;
    owner.geofencing = next;
    await owner.save();

    await audit(workspaceId, String((req as any).userId), 'AttendanceGeofencing', before, next, req);
    res.json({ message: 'Geo-fencing settings saved', settings: { ...readPolicy(next), office: next.office } });

    if (!current.wfhEnabled && next.wfhEnabled) {
      notifyApprovalsWithoutLocation(workspaceId, String((req as any).userId))
        .catch((e) => console.error('[geofence/notifyAffected]', e));
    }
  } catch (err) { sendErrorResponse(res, err, '[geofence/updateSettings]'); }
}

/** WFH fencing was just switched on: tell people whose approval has no location, and their approvers. */
async function notifyApprovalsWithoutLocation(workspaceId: string, actorId: string): Promise<void> {
  const open: any[] = await WFHRequest.find({ workspaceId, status: 'approved', endDate: { $gte: todayISTDate() } });
  for (const r of open) {
    if ((await approvedPlaces(String(r.requestedBy), workspaceId)).length) continue;
    await createActivityNotification({
      workspaceId, actorId,
      baseRecipientIds: [String(r.requestedBy), String(r.reviewerId ?? '')],
      module: 'wfhRequest', entityId: String(r._id), event: 'location-required',
      title: 'WFH location needed',
      message: 'WFH geo-fencing is now on. Add a WFH location and get it approved before marking attendance from home.',
      link: '/dashboard/wfh?tab=my-locations',
    });
  }
}

// PUT /api/attendance/geofence/locations/:id   { latitude, longitude, address, radiusMeters } or { clear: true }
export async function setBranchGeo(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = workspaceOf(req);
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Location not found' }); return; }
    const branch: any = await Location.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!branch) { res.status(404).json({ message: 'Location not found' }); return; }

    const before = branch.geo?.toObject?.() ?? branch.geo ?? null;
    let geo: any = null;
    if (!req.body?.clear) {
      const place = readPlace(req.body);
      if (typeof place === 'string') { res.status(400).json({ message: place }); return; }
      geo = place;
      if (req.body.radiusMeters !== undefined && req.body.radiusMeters !== null) {
        const radius = readRadius(req.body.radiusMeters, 'officeRadiusMeters');
        if (typeof radius === 'string') { res.status(400).json({ message: radius }); return; }
        geo.radiusMeters = radius;
      }
    }
    branch.geo = geo;
    await branch.save();
    // A branch change is a policy change too (it affects the check-out exception).
    await User.updateOne({ _id: workspaceId, geofencing: { $ne: null } }, { $inc: { 'geofencing.version': 1 } });
    await audit(workspaceId, String((req as any).userId), 'AttendanceBranchLocation', { name: branch.name, geo: before }, { name: branch.name, geo }, req);
    res.json({ message: 'Branch location saved', location: branch });
  } catch (err) { sendErrorResponse(res, err, '[geofence/setBranchGeo]'); }
}

/** Status for the signed-in person; with a location it also says whether that position would be accepted. */
async function statusFor(req: Request, rawLocation?: unknown) {
  const memberId = String((req as any).userId);
  const workspaceId = workspaceOf(req);
  const { policy, office: mainOffice } = await loadPolicy(workspaceId);
  const enabled = policy.officeEnabled || policy.wfhEnabled;

  const member: any = await TeamMember.findById(memberId)
    .select('name email department reportingManager reportingManagerModel')
    .populate('department', 'name')
    .populate('reportingManager', 'name');
  const owner: any = member?.reportingManager ? null : await User.findById(workspaceId).select('name email');
  const isOwner = (req as any).accountType === 'owner';

  const { facts, request } = await loadWfh(memberId, workspaceId, new Date());
  const shift: any = await resolveShift(memberId, workspaceId).catch(() => null);
  const offices = enabled && policy.officeEnabled ? await resolveOffices(memberId, workspaceId, policy, mainOffice) : [];
  const requiresLocation = enabled && needsLocation(policy, facts);

  const wfhState = facts.approved ? 'approved' : facts.pending ? 'pending' : facts.revoked ? 'revoked' : facts.expired ? 'expired' : 'none';
  let message = '';
  if (facts.approved) {
    message = policy.wfhEnabled
      ? 'Your Work From Home request has been approved. Please mark attendance within your approved remote working location.'
      : 'Your Work From Home request has been approved. You can mark attendance remotely during the approved period.';
  } else if (facts.pending) message = GEO_MESSAGES.WFH_REQUEST_PENDING;

  const read = rawLocation !== undefined && requiresLocation ? readFix(rawLocation, policy) : null;
  const decision = read ? evaluateAttendance({ policy, wfh: facts, office: offices, fix: read.fix ?? null, fixError: read.code }) : null;
  // Show the office the reading was measured against, else the first one they may use.
  const office = offices.find((o) => o.locationId === decision?.officeLocationId) ?? offices[0] ?? null;

  const result: any = {
    officeEnabled: policy.officeEnabled,
    wfhEnabled: policy.wfhEnabled,
    requiresLocation,
    mode: facts.approved ? 'wfh' : 'office',
    message,
    maxAccuracyMeters: policy.maxAccuracyMeters,
    offices: offices.map((o) => o.name),
    office: office && { name: office.name, address: office.address, radiusMeters: office.radiusMeters, latitude: office.latitude, longitude: office.longitude },
    wfh: {
      state: wfhState,
      startDate: request ? istDateKey(request.startDate) : null,
      endDate: request ? istDateKey(request.endDate) : null,
      places: policy.wfhEnabled
        ? placesFor(request, await approvedPlaces(memberId, workspaceId)).map((p: any) => ({ _id: p._id, label: p.label, address: p.address }))
        : [],
      radiusMeters: policy.wfhEnabled ? policy.wfhRadiusMeters : null,
    },
    employee: {
      id: memberId, name: member?.name ?? (isOwner ? owner?.name : undefined), email: member?.email ?? (isOwner ? owner?.email : undefined),
      department: member?.department?.name ?? null,
      manager: isOwner ? null : member?.reportingManager?.name ?? owner?.name ?? null,
    },
    shift: shift ? { name: shift.name, startTime: shift.startTime, endTime: shift.endTime } : null,
    mapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
  };

  if (decision) {
    const d = decision;
    result.check = {
      allowed: d.allowed, mode: d.mode, code: d.code ?? null,
      message: d.code === 'LOCATION_ACCURACY_LOW'
        ? accuracyMessage((rawLocation as any).accuracy, policy.maxAccuracyMeters, d.distanceMeters, d.radiusMeters)
        : d.message ?? (d.mode === 'office' ? 'You are within the authorized office location. You can mark your attendance.' : message),
      distanceMeters: d.distanceMeters ?? null, radiusMeters: d.radiusMeters ?? null,
      accuracy: (rawLocation as any)?.accuracy ?? null,
    };
  }
  return result;
}

// GET /api/attendance/geofence/status
export async function getGeoStatus(req: Request, res: Response): Promise<void> {
  try { res.json(await statusFor(req)); }
  catch (err) { sendErrorResponse(res, err, '[geofence/status]'); }
}

// POST /api/attendance/geofence/verify { location } — a preview only; check-in and check-out verify again.
export async function verifyLocation(req: Request, res: Response): Promise<void> {
  try { res.json(await statusFor(req, req.body?.location ?? null)); }
  catch (err) { sendErrorResponse(res, err, '[geofence/verify]'); }
}

// GET /api/attendance/geofence/report?from&to&memberId&departmentId&locationId&managerId&mode&verification&wfhStatus
export async function getLocationReport(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = workspaceOf(req);
    const q = req.query as Record<string, string | undefined>;
    const today = istDateKey(new Date());
    const from = startOfISTDay(new Date(q.from || today));
    const to = startOfISTDay(new Date(q.to || q.from || today));
    if (isNaN(from.getTime()) || isNaN(to.getTime()) || to < from || to.getTime() - from.getTime() > 93 * 86400000) {
      res.status(400).json({ message: 'Choose a date range of up to three months' }); return;
    }
    for (const key of ['memberId', 'departmentId', 'locationId', 'managerId']) {
      if (q[key] && !mongoose.isValidObjectId(q[key])) { res.status(400).json({ message: `${key} is not valid` }); return; }
    }

    if (q.wfhStatus && !['pending', 'approved', 'rejected', 'cancelled', 'revoked'].includes(q.wfhStatus)) {
      res.status(400).json({ message: 'wfhStatus is not valid' }); return;
    }
    const everyone: any[] = await TeamMember.find({ invitedBy: workspaceId })
      .select('name email department location reportingManager')
      .populate('department', 'name').populate('location', 'name').populate('reportingManager', 'name');
    // The owner checks in too, but isn't a TeamMember.
    everyone.push(await ownerPerson(workspaceId));
    const idOf = (v: any) => String(v?._id ?? v ?? '');
    // Filter choices always come from the whole workspace, so narrowing one filter never empties another.
    const choices = (key: 'department' | 'location' | 'reportingManager') =>
      [...new Map(everyone.filter((m) => m[key]?.name).map((m) => [idOf(m[key]), { _id: idOf(m[key]), name: m[key].name }])).values()];
    const options = { departments: choices('department'), branches: choices('location'), managers: choices('reportingManager') };
    let members = everyone.filter((m) =>
      (!q.memberId || String(m._id) === q.memberId) &&
      (!q.departmentId || idOf(m.department) === q.departmentId) &&
      (!q.locationId || idOf(m.location) === q.locationId) &&
      (!q.managerId || idOf(m.reportingManager) === q.managerId));
    if (q.wfhStatus) {
      // People with a WFH request in that state overlapping the chosen dates.
      const matching: any[] = await WFHRequest.find({ workspaceId, status: q.wfhStatus as any, startDate: { $lte: to }, endDate: { $gte: from } }).select('requestedBy');
      const allowed = new Set(matching.map((w) => String(w.requestedBy)));
      members = members.filter((m) => allowed.has(String(m._id)));
    }
    const byId = new Map(members.map((m) => [String(m._id), m]));
    const ids = [...byId.keys()];

    const viewer = String((req as any).userId);
    let isAdmin = (req as any).accountType === 'owner';
    if (!isAdmin) {
      const me: any = await TeamMember.findById(viewer).select('role').populate('role', 'accessLevel');
      isAdmin = me?.role?.accessLevel === 'Admin';
    }
    // Exact positions (often someone's home) only for owner/Admin and the person's own manager.
    const maySeeCoordinates = (memberId: string) => isAdmin || idOf(byId.get(memberId)?.reportingManager) === viewer;
    const personOf = (id: string) => {
      const m = byId.get(id);
      return { memberId: id, name: m?.name ?? 'Former member', department: m?.department?.name ?? null, branch: m?.location?.name ?? null };
    };
    const strip = (loc: any, memberId: string) => loc && {
      distanceMeters: loc.distanceMeters, radiusMeters: loc.radiusMeters, accuracy: loc.accuracy, mode: loc.mode,
      ...(maySeeCoordinates(memberId) ? { latitude: loc.latitude, longitude: loc.longitude } : {}),
    };

    const filter: Record<string, unknown> = { workspaceId, teamMemberId: { $in: ids }, date: { $gte: from, $lte: to } };
    if (q.mode === 'wfh') filter.status = 'wfh';
    if (q.mode === 'office') filter.status = 'present';
    if (q.verification) filter.verificationStatus = q.verification;
    const range = { $gte: from, $lt: new Date(to.getTime() + 86400000) };

    const [records, attempts, wfh] = await Promise.all([
      Attendance.find(filter).select('+checkInLocation +checkOutLocation').sort({ date: -1 }).limit(1000),
      AttendanceAttempt.find({ workspaceId, teamMemberId: { $in: ids }, createdAt: range }).select('+latitude +longitude').sort({ createdAt: -1 }).limit(500),
      WFHRequest.find({ workspaceId, requestedBy: { $in: ids }, startDate: { $lte: to }, endDate: { $gte: from } }).select('status'),
    ]);

    const rows = records.map((r: any) => {
      const id = String(r.teamMemberId);
      return {
        _id: r._id, ...personOf(id), date: istDateKey(r.date), checkIn: r.checkIn, checkOut: r.checkOut ?? null,
        mode: r.status === 'wfh' ? 'wfh' : 'office', verification: r.verificationStatus ?? 'not_required',
        missingCheckOut: needsReview(r), dayStatus: r.dayStatus ?? null,
        checkInLocation: strip(r.checkInLocation, id), checkOutLocation: strip(r.checkOutLocation, id),
      };
    });
    const tries = attempts.map((a: any) => {
      const id = String(a.teamMemberId);
      return {
        _id: a._id, ...personOf(id), at: a.createdAt, action: a.action, outcome: a.outcome, code: a.code, mode: a.mode,
        flags: a.flags, distanceMeters: a.distanceMeters ?? null, radiusMeters: a.radiusMeters ?? null, accuracy: a.accuracy ?? null,
        ...(maySeeCoordinates(id) ? { latitude: a.latitude, longitude: a.longitude } : {}),
      };
    });
    const count = <T>(list: T[], test: (x: T) => boolean) => list.filter(test).length;
    res.json({
      summary: {
        office: count(rows, (r: any) => r.mode === 'office'),
        wfh: count(rows, (r: any) => r.mode === 'wfh'),
        missingCheckOuts: count(rows, (r: any) => r.missingCheckOut),
        failed: count(tries, (a: any) => a.outcome === 'rejected'),
        officeViolations: count(tries, (a: any) => a.code === 'OUTSIDE_OFFICE_GEOFENCE'),
        wfhViolations: count(tries, (a: any) => a.code === 'OUTSIDE_WFH_GEOFENCE'),
        suspicious: count(tries, (a: any) => a.outcome !== 'rejected' || a.flags?.length > 0),
        wfhApproved: count(wfh, (w: any) => w.status === 'approved'),
        wfhPending: count(wfh, (w: any) => w.status === 'pending'),
        wfhRejected: count(wfh, (w: any) => w.status === 'rejected'),
      },
      records: rows,
      attempts: tries,
      options,
    });
  } catch (err) { sendErrorResponse(res, err, '[geofence/report]'); }
}

// GET /api/attendance/geofence/audit
export async function getGeoAudit(req: Request, res: Response): Promise<void> {
  try {
    const entries = await AuditLog.find({
      workspaceId: workspaceOf(req), resourceType: { $in: ['AttendanceGeofencing', 'AttendanceBranchLocation', 'AttendanceOfficeAssignment', 'WFHRequest'] },
    }).sort({ timestamp: -1 }).limit(100);
    res.json({ entries });
  } catch (err) { sendErrorResponse(res, err, '[geofence/audit]'); }
}
