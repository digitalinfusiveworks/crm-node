/** Reads the facts the geo-fencing rules need, and records what happened. Rules live in utils/geofence.ts. */
import AttendanceAttempt from '../models/AttendanceAttempt';
import { AuditLog } from '../models/AuditLog';
import Location from '../models/Location';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import WFHRequest from '../models/WFHRequest';
import WfhPlace from '../models/WfhPlace';
import { createActivityNotification } from './notificationService';
import { resolveShift } from '../controllers/shift';
import { istMinutesSinceMidnight, startOfISTDay } from '../utils/istDate';
import { GeoPolicy, GeoPoint, WfhFacts, NO_WFH, halfDayApplies, isValidPoint, readPolicy } from '../utils/geofence';

export async function loadPolicy(workspaceId: string): Promise<{ policy: GeoPolicy; office: (GeoPoint & { address?: string }) | null }> {
  const owner: any = await User.findById(workspaceId).select('geofencing');
  const raw = owner?.geofencing;
  return { policy: readPolicy(raw), office: isValidPoint(raw?.office) ? (raw.office as GeoPoint & { address?: string }) : null };
}

export interface OfficeTarget extends GeoPoint { radiusMeters: number; name: string; address?: string; locationId: string | null }

/**
 * A person assigned to offices that have coordinates is checked against those only. Anyone not yet assigned
 * (including the owner) may use the main office or any other office.
 */
export async function resolveOffices(
  memberId: string, workspaceId: string, policy: GeoPolicy, mainOffice: (GeoPoint & { address?: string }) | null,
): Promise<OfficeTarget[]> {
  const target = (b: any): OfficeTarget => ({
    latitude: b.geo.latitude, longitude: b.geo.longitude, address: b.geo.address,
    radiusMeters: b.geo.radiusMeters || policy.officeRadiusMeters, name: b.name, locationId: String(b._id),
  });
  const member: any = await TeamMember.findById(memberId).select('location extraOffices');
  if (member?.location) {
    const assigned: any[] = await Promise.all([member.location, ...(member.extraOffices ?? [])]
      .map((id: any) => Location.findOne({ _id: id, workspaceId, isDeleted: false })));
    const usable = assigned.filter((b) => b && isValidPoint(b.geo)).map(target);
    if (usable.length) return usable;
  }
  const branches: any[] = (await Location.find({ workspaceId, isDeleted: false })) ?? [];
  const others = branches.filter((b) => isValidPoint(b.geo)).map(target);
  if (!mainOffice) return others;
  return [{
    latitude: mainOffice.latitude, longitude: mainOffice.longitude, address: mainOffice.address,
    radiusMeters: policy.officeRadiusMeters, name: 'Main office', locationId: null,
  }, ...others];
}

export interface WfhContext { facts: WfhFacts; request: any | null }

const DAY_MS = 24 * 60 * 60 * 1000;

/** The locations the owner or an Admin has approved for this person. */
/** The location chosen on the request; requests without one (assigned, or older) accept any approved location. */
export function placesFor(request: any, approved: any[]): any[] {
  return request?.placeId ? approved.filter((p) => String(p._id) === String(request.placeId)) : approved;
}

export async function approvedPlaces(memberId: string, workspaceId: string): Promise<any[]> {
  return WfhPlace.find({ workspaceId, memberId, status: 'approved' });
}

/** What the person's WFH requests allow right now. */
export async function loadWfh(memberId: string, workspaceId: string, now: Date): Promise<WfhContext> {
  const today = startOfISTDay(now);
  const requests: any[] = await WFHRequest.find({
    requestedBy: memberId, workspaceId,
    startDate: { $lte: today }, endDate: { $gte: new Date(today.getTime() - 7 * DAY_MS) },
  });
  if (!requests.length) return { facts: NO_WFH, request: null };

  const covers = (r: any) => r.startDate <= today && r.endDate >= today;
  let shift: any = null;
  const usable: any[] = [];
  for (const r of requests.filter((x) => x.status === 'approved' && covers(x))) {
    if (r.isHalfDay && r.halfDayPeriod) {
      shift = shift ?? await resolveShift(memberId, workspaceId);
      if (!halfDayApplies(r.halfDayPeriod, istMinutesSinceMidnight(now), shift.startTime, shift.endTime)) continue;
    }
    usable.push(r);
  }
  const request = usable[0] ?? null;
  const homes = request ? placesFor(request, await approvedPlaces(memberId, workspaceId)) : [];
  return {
    request,
    facts: {
      approved: request ? { id: String(request._id), homes } : null,
      pending: requests.some((r) => r.status === 'pending' && covers(r)),
      revoked: requests.some((r) => r.status === 'revoked' && covers(r)),
      expired: requests.some((r) => r.status === 'approved' && r.endDate < today),
    },
  };
}

/** Never let bookkeeping turn an attendance decision into an error. */
export async function recordAttempt(entry: Record<string, unknown>): Promise<void> {
  try {
    await AttendanceAttempt.create(entry);
    if (entry.outcome !== 'rejected') {
      const member: any = await TeamMember.findById(entry.teamMemberId).select('name');
      await createActivityNotification({
        workspaceId: String(entry.workspaceId),
        actorId: String(entry.teamMemberId),
        baseRecipientIds: [String(entry.workspaceId)],
        module: 'attendanceCorrection',
        entityId: String(entry.teamMemberId),
        event: 'flagged',
        title: 'Attendance needs review',
        message: `${member?.name ?? 'A team member'}'s ${entry.action === 'checkin' ? 'check-in' : 'check-out'} was flagged for review`,
        link: '/dashboard/attendance?view=location',
      });
    }
  } catch (err) {
    console.error('[geofence/attempt]', err);
  }
}

export async function audit(workspaceId: string, actorId: string, resourceType: string, before: unknown, after: unknown, req?: { ip?: string; headers?: any }): Promise<void> {
  try {
    await AuditLog.create({
      workspaceId, userId: actorId, action: 'SETTINGS_CHANGED', resourceType,
      changes: { before, after }, ipAddress: req?.ip, userAgent: req?.headers?.['user-agent'],
    });
  } catch (err) {
    console.error('[geofence/audit]', err);
  }
}
