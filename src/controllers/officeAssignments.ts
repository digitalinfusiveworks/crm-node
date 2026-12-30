/** Which offices each person checks in from. Set by their reporting manager, the owner or an Admin. */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Location from '../models/Location';
import TeamMember from '../models/TeamMember';
import { audit } from '../services/geofenceService';
import { createActivityNotification } from '../services/notificationService';
import { approvesOwn } from '../services/selfApproval';
import { sendErrorResponse } from '../utils/errorResponse';
import { isValidPoint } from '../utils/geofence';

const who = (req: Request) => ({ userId: String((req as any).userId), workspaceId: String((req as any).workspaceId) });

/** The person's offices, main one first. */
const officesOf = (m: any): string[] => (m.location ? [...new Set([m.location, ...(m.extraOffices ?? [])].map(String))] : []);

// GET /api/attendance/geofence/assignments — the people the caller may assign, and the offices to choose from
export async function listOfficeAssignments(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = who(req);
    const all = await approvesOwn(userId, (req as any).accountType);
    const people: any[] = await TeamMember.find({
      invitedBy: workspaceId, status: { $in: ['active', 'pending'] }, isDeleted: { $ne: true },
      ...(all ? {} : { reportingManager: userId }),
    }).select('name email location extraOffices').sort({ name: 1 });
    const offices: any[] = await Location.find({ workspaceId, isDeleted: false }).select('name geo').sort({ name: 1 });
    res.json({
      people: people.map((p) => ({ _id: p._id, name: p.name, email: p.email, locationId: p.location ?? null, locationIds: officesOf(p) })),
      offices: offices.filter((o) => isValidPoint(o.geo)).map((o) => ({ _id: o._id, name: o.name, address: o.geo.address })),
    });
  } catch (err) { sendErrorResponse(res, err, '[geofence/assignments]'); }
}

// PUT /api/attendance/geofence/assignments/:memberId { locationIds: string[] }  (or the older { locationId: string | null })
export async function assignOffice(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = who(req);
    const member: any = mongoose.isValidObjectId(req.params.memberId)
      ? await TeamMember.findOne({ _id: req.params.memberId, invitedBy: workspaceId, isDeleted: { $ne: true } }) : null;
    if (!member) { res.status(404).json({ message: 'Person not found' }); return; }
    if (String(member.reportingManager ?? '') !== userId && !(await approvesOwn(userId, (req as any).accountType))) {
      res.status(403).json({ message: 'Only their reporting manager, the owner or an Admin can assign the office' }); return;
    }

    const body = req.body ?? {};
    const wanted: unknown[] = Array.isArray(body.locationIds) ? body.locationIds : body.locationId ? [body.locationId] : [];
    const ids = [...new Set(wanted.map(String))];
    if (ids.length > 20) { res.status(400).json({ message: 'Choose at most 20 offices' }); return; }
    const offices: any[] = await Promise.all(ids.map((id) =>
      (mongoose.isValidObjectId(id) ? Location.findOne({ _id: id, workspaceId, isDeleted: false }) : null)));
    if (offices.some((o) => !o || !isValidPoint(o.geo))) { res.status(400).json({ message: 'Choose an office that has a location set' }); return; }

    const before = officesOf(member);
    member.location = offices[0]?._id ?? null;
    member.extraOffices = offices.slice(1).map((o) => o._id);
    await member.save();
    await audit(workspaceId, userId, 'AttendanceOfficeAssignment', { memberId: member._id, locationIds: before }, { memberId: member._id, locationIds: ids }, req);
    const names = offices.map((o) => o.name).join(', ');
    res.json({ message: offices.length ? `${offices.length > 1 ? 'Offices' : 'Office'} set to ${names}` : 'Office assignment removed' });

    if (offices.length && String(member._id) !== userId) {
      try {
        await createActivityNotification({
          workspaceId, actorId: userId, baseRecipientIds: [String(member._id)],
          module: 'attendanceCorrection', entityId: String(member._id), event: 'office-assigned',
          title: 'Office assigned', message: `Check in from ${offices.map((o) => o.name).join(' or ')}`, link: '/dashboard/attendance',
          emailCopy: false,
        });
      } catch (err) { console.error('[geofence/assignments/notify]', err); }
    }
  } catch (err) { sendErrorResponse(res, err, '[geofence/assign]'); }
}
