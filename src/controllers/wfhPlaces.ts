/** Saved WFH locations: a person adds as many as they need; the owner or an Admin approves each one. */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import TeamMember from '../models/TeamMember';
import WfhPlace from '../models/WfhPlace';
import WfhPlaceHistory from '../models/WfhPlaceHistory';
import { recordHistory, seedHistory } from '../services/wfhPlaceHistory';
import { createActivityNotification } from '../services/notificationService';
import { audit } from '../services/geofenceService';
import { sendErrorResponse } from '../utils/errorResponse';
import { readPlace } from './geofence';
import { approvesOwn, ownerPerson } from '../services/selfApproval';

/** Not a product limit, only a stop against runaway scripts. */
export const MAX_PLACES = 50;

const who = (req: Request) => ({ userId: String((req as any).userId), workspaceId: String((req as any).workspaceId) });
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

async function tell(req: Request, place: any, to: string, event: string, title: string, message: string, tab: string): Promise<void> {
  try {
    await createActivityNotification({
      workspaceId: String(place.workspaceId), actorId: who(req).userId, baseRecipientIds: [to],
      module: 'wfhRequest', entityId: String(place._id), event, title, message, link: `/dashboard/wfh?tab=${tab}`,
    });
  } catch (err) { console.error('[wfh/places/notify]', err); }
}

// GET /api/attendance/wfh/places
export async function listMyPlaces(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = who(req);
    res.json({ places: await WfhPlace.find({ workspaceId, memberId: userId }).sort({ createdAt: -1 }) });
  } catch (err) { sendErrorResponse(res, err, '[wfh/places]'); }
}

// POST /api/attendance/wfh/places { label, address, latitude, longitude }
export async function addPlace(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = who(req);
    const label = text(req.body?.label, 60);
    const point = readPlace(req.body);
    if (!label) { res.status(400).json({ message: 'Name this location, for example Home' }); return; }
    if (typeof point === 'string' || !point.address) {
      res.status(400).json({ code: 'INVALID_LOCATION_COORDINATES', message: 'Choose the location on the map and enter its address' }); return;
    }
    if (await WfhPlace.countDocuments({ workspaceId, memberId: userId }) >= MAX_PLACES) {
      res.status(409).json({ message: `Remove a location first. You can keep up to ${MAX_PLACES}.` }); return;
    }
    const self = await approvesOwn(userId, (req as any).accountType);
    const place = await WfhPlace.create({
      workspaceId, memberId: userId, label, ...point,
      ...(self ? { status: 'approved', reviewedBy: userId, reviewedAt: new Date() } : { status: 'pending' }),
    });
    await recordHistory(place, 'added', userId);
    if (self) await recordHistory(place, 'approved', userId);
    res.status(201).json({ message: self ? 'Location saved' : 'Location sent for approval', place });
    if (!self) await tell(req, place, workspaceId, 'location-change', 'WFH location needs approval', `A team member added a work-from-home location: ${label}`, 'locations');
  } catch (err) { sendErrorResponse(res, err, '[wfh/places/add]'); }
}

// PUT /api/attendance/wfh/places/:id { label, address, latitude, longitude } — own location only
export async function updatePlace(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = who(req);
    const place: any = mongoose.isValidObjectId(req.params.id)
      ? await WfhPlace.findOne({ _id: req.params.id, workspaceId, memberId: userId }) : null;
    if (!place) { res.status(404).json({ message: 'Location not found' }); return; }
    const label = text(req.body?.label, 60);
    const point = readPlace(req.body);
    if (!label) { res.status(400).json({ message: 'Name this location, for example Home' }); return; }
    if (typeof point === 'string' || !point.address) {
      res.status(400).json({ code: 'INVALID_LOCATION_COORDINATES', message: 'Choose the location on the map and enter its address' }); return;
    }
    const before = { label: place.label, address: place.address, latitude: place.latitude, longitude: place.longitude, status: place.status };
    const self = await approvesOwn(userId, (req as any).accountType);
    await seedHistory(place);
    // A new position needs a new decision.
    Object.assign(place, { label, ...point, status: self ? 'approved' : 'pending', reviewNote: undefined,
      reviewedBy: self ? userId : undefined, reviewedAt: self ? new Date() : undefined });
    await place.save();
    await recordHistory(place, 'edited', userId);
    await audit(workspaceId, userId, 'WfhPlace', before, { label, ...point, status: place.status }, req);
    res.json({ message: self ? 'Location updated' : 'Location sent for approval', place });
    if (!self) await tell(req, place, workspaceId, 'location-change', 'WFH location needs approval', `A team member changed a work-from-home location: ${label}`, 'locations');
  } catch (err) { sendErrorResponse(res, err, '[wfh/places/update]'); }
}

// DELETE /api/attendance/wfh/places/:id — own location only; it stops counting at once
export async function removePlace(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = who(req);
    const place: any = mongoose.isValidObjectId(req.params.id)
      ? await WfhPlace.findOne({ _id: req.params.id, workspaceId, memberId: userId }) : null;
    if (!place) { res.status(404).json({ message: 'Location not found' }); return; }
    await seedHistory(place);
    await place.deleteOne();
    await recordHistory(place, 'removed', userId);
    await audit(workspaceId, userId, 'WfhPlace', { label: place.label, address: place.address, status: place.status }, null, req);
    res.json({ message: 'Location removed' });
  } catch (err) { sendErrorResponse(res, err, '[wfh/places/remove]'); }
}

// GET /api/attendance/wfh/places/review — every saved location in the workspace (owner/Admin)
export async function listPlacesForReview(req: Request, res: Response): Promise<void> {
  try {
    const { workspaceId } = who(req);
    const places: any[] = await WfhPlace.find({ workspaceId }).sort({ createdAt: -1 }).limit(1000);
    const members: any[] = await TeamMember.find({ _id: { $in: places.map((p) => p.memberId) }, invitedBy: workspaceId }).select('name');
    const names = new Map(members.map((m) => [String(m._id), m.name]));
    if (places.some((p) => String(p.memberId) === workspaceId)) names.set(workspaceId, (await ownerPerson(workspaceId)).name);
    res.json({
      places: places.map((p) => ({
        _id: p._id, memberId: p.memberId, isOwnerPlace: String(p.memberId) === workspaceId, memberName: names.get(String(p.memberId)) ?? 'Former member',
        label: p.label, address: p.address, latitude: p.latitude, longitude: p.longitude,
        status: p.status, reviewNote: p.reviewNote, createdAt: p.createdAt,
      })),
    });
  } catch (err) { sendErrorResponse(res, err, '[wfh/places/review]'); }
}

// PATCH /api/attendance/wfh/places/:id/review { approve: boolean, note } — declining an approved one withdraws it
export async function reviewPlace(req: Request, res: Response): Promise<void> {
  try {
    const { userId, workspaceId } = who(req);
    const place: any = mongoose.isValidObjectId(req.params.id)
      ? await WfhPlace.findOne({ _id: req.params.id, workspaceId }) : null;
    if (!place) { res.status(404).json({ message: 'Location not found' }); return; }
    if (String(place.memberId) === userId && !(await approvesOwn(userId, (req as any).accountType))) {
      res.status(403).json({ code: 'UNAUTHORIZED_APPROVER', message: 'Someone else must approve your own location' }); return;
    }
    if (String(place.memberId) === workspaceId && userId !== workspaceId) {
      res.status(403).json({ code: 'UNAUTHORIZED_APPROVER', message: "Only the owner can change the owner's location" }); return;
    }
    const approve = req.body?.approve === true;
    const note = text(req.body?.note, 500);
    if (!approve && !note) { res.status(400).json({ message: 'Give a reason' }); return; }

    const before = place.status;
    await seedHistory(place);
    place.status = approve ? 'approved' : 'rejected';
    place.reviewNote = note || undefined;
    place.reviewedBy = userId;
    place.reviewedAt = new Date();
    await place.save();
    await recordHistory(place, approve ? 'approved' : before === 'approved' ? 'withdrawn' : 'rejected', userId, note);
    await audit(workspaceId, userId, 'WfhPlace', { id: place._id, status: before }, { status: place.status, note }, req);
    res.json({ message: approve ? 'Location approved' : 'Location rejected', place });
    await tell(req, place, String(place.memberId), approve ? 'location-approved' : 'location-declined',
      approve ? 'WFH location approved' : 'WFH location rejected',
      approve ? `You can work from "${place.label}" on approved WFH days` : `"${place.label}" was not approved: ${note}`, 'my-locations');
  } catch (err) { sendErrorResponse(res, err, '[wfh/places/decide]'); }
}

// GET /api/attendance/wfh/places/history?memberId= — newest first (owner/Admin)
export async function listPlaceHistory(req: Request, res: Response): Promise<void> {
  try {
    const { workspaceId } = who(req);
    const memberId = typeof req.query.memberId === 'string' && mongoose.isValidObjectId(req.query.memberId) ? req.query.memberId : null;
    const scope = memberId ? { workspaceId, memberId } : { workspaceId };
    const places: any[] = await WfhPlace.find(scope).limit(1000);
    for (const place of places) await seedHistory(place);
    const rows: any[] = await WfhPlaceHistory.find(scope).sort({ at: -1 }).limit(500);
    const ids = [...new Set(rows.flatMap((r) => [r.memberId, r.actorId]).filter(Boolean).map(String))];
    const members: any[] = await TeamMember.find({ _id: { $in: ids }, invitedBy: workspaceId }).select('name');
    const names = new Map(members.map((m) => [String(m._id), m.name]));
    if (rows.some((r) => String(r.memberId) === workspaceId)) names.set(workspaceId, (await ownerPerson(workspaceId)).name);
    const actor = (id: unknown) => (String(id) === workspaceId ? 'Owner' : names.get(String(id)) ?? 'Former member');
    res.json({
      history: rows.map((r) => ({
        _id: r._id, placeId: r.placeId, memberId: r.memberId, memberName: names.get(String(r.memberId)) ?? 'Former member',
        label: r.label, address: r.address, action: r.action, note: r.note, at: r.at, actorName: actor(r.actorId),
      })),
    });
  } catch (err) { sendErrorResponse(res, err, '[wfh/places/history]'); }
}
