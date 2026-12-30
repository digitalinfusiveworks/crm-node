import {useGoogleVersion} from '../services/meetingsImport';
import mongoose from 'mongoose';
import { bookingPagesEnabled } from '../models/MeetingBooking';
import { Meeting, MeetingType, MeetingActivity, MeetingNote, MeetingSettings, OPEN_STATUSES } from '../models/Meetings';
import { handle, E, MeetingsError, oid, num, list, EMAIL, escRe, inviteTokenFor, sha, Ctx } from '../utils/meetingsHttp';
import { isValidTimeZone, MIN, DAY, dateKeyOf, addDaysToKey, dayBounds } from '../utils/meetingsTime';
import {
  actorOf, can, need, directory, teamsOf, brief, visibility, canEdit, canCancel, isOwnMeeting,
  getSettings, workspaceTz, orgInfo, publicBase, Actor, Person,
} from '../services/meetingsAccess';
import { lookups, present, normalizeLocation, validateLocation } from '../services/meetingsPresent';
import { conflictsFor, withinAvailability } from '../services/meetingsEngine';
import { syncMeeting, googleConfigured } from '../services/meetingsGoogle';
import { notifyMeeting, prefsOf, EVENTS, defaultPrefs } from '../services/meetingsNotify';
import { CalendarConnection } from '../models/Meetings';
import { htmlToText } from '../utils/htmlText';

type Oid = mongoose.Types.ObjectId;
const log = (a: Actor | null, wid: Oid, meetingId: any, action: string, description: string, metadata: any = {}) =>
  MeetingActivity.create({ workspaceId: wid, meetingId, actorUserId: a?.userId || null, actorName: a?.name, action, description, metadata });

async function ctxActor(c: Ctx) { return actorOf(c.req); }

/** People (host or participants) without a connected Google Calendar: they get no email and no calendar invite. */
async function notConnected(wid: Oid, ids: any[], dir: Person[]) {
  const all = [...new Set(ids.map(String))];
  const ok = new Set((await CalendarConnection.find({ workspaceId: wid, userId: { $in: all }, provider: 'google', status: 'connected' }).select('userId').lean()).map((c: any) => String(c.userId)));
  return all.filter(id => !ok.has(id)).map(id => ({ id, name: dir.find(p => p.id === id)?.name || 'Team member' }));
}

/** Load one meeting the actor is allowed to see (else 404 — never reveal it exists). */
async function visibleMeeting(a: Actor, id: string, dir?: Person[]) {
  const _id = oid(id); if (!_id) throw E.notFound();
  const wide = await visibility(a, can(a, 'view_all') ? 'all' : can(a, 'view_team') ? 'team' : 'my', dir);
  const m: any = await Meeting.findOne({ _id, workspaceId: a.workspaceId, ...wide });
  if (!m) throw E.notFound();
  return m;
}
const widestScope = (a: Actor) => (can(a, 'view_all') ? 'all' : can(a, 'view_team') ? 'team' : 'my');
const isOpen = (m: any) => OPEN_STATUSES.includes(m.status);

function inviteesFrom(meetingId: any, raw: any[], prev: any[] = []) {
  const prevBy = new Map(prev.map(i => [i.email, i]));
  return (raw || []).filter((i, n, all) => all.findIndex(x => String(x.email || '').trim().toLowerCase() === String(i.email || '').trim().toLowerCase()) === n).map(i => {
    const email = String(i.email || '').trim().toLowerCase();
    return { name: String(i.name || '').trim(), email, responseStatus: prevBy.get(email)?.responseStatus || 'needs_action', inviteTokenHash: sha(inviteTokenFor(meetingId, email)) };
  });
}

// ── List / get ────────────────────────────────────────────────────────────────────────────
export async function buildFilter(a: Actor, q: any, dir: Person[]) {
  const and: any[] = [{ workspaceId: a.workspaceId }, await visibility(a, q.scope || 'my', dir)];
  const statuses = list(q.status);
  if (statuses.length) and.push({ status: { $in: statuses } });
  if (oid(q.hostUserId)) and.push({ hostUserId: oid(q.hostUserId) });
  if (q.origin === 'internal') and.push({ $or: [{ origin: 'internal' }, { origin: { $exists: false } }] });
  if (q.origin === 'booking_page' || q.origin === 'google') and.push({ origin: q.origin });
  if (q.teamId) { const ids = dir.filter(p => p.teamIds.includes(String(q.teamId))).map(p => oid(p.id)!); and.push({ hostUserId: { $in: ids } }); }
  if (oid(q.meetingTypeId)) and.push({ meetingTypeId: oid(q.meetingTypeId) });
  if (q.sourceModule) and.push({ 'source.module': String(q.sourceModule) });
  if (q.sourceRecordId) and.push({ 'source.recordId': String(q.sourceRecordId) });
  const range: any = {};
  if (q.from && !Number.isNaN(Date.parse(q.from))) {
    const from = new Date(q.from);
    if (q.rangeMode === 'overlap') and.push({ endAt: { $gt: from } });
    else range.$gte = from;
  }
  if (q.to && !Number.isNaN(Date.parse(q.to))) range.$lt = new Date(q.to);
  if (Object.keys(range).length) and.push({ startAt: range });
  if (q.endBefore && !Number.isNaN(Date.parse(q.endBefore))) and.push({ endAt: { $lt: new Date(q.endBefore) } });
  if (q.endAfter && !Number.isNaN(Date.parse(q.endAfter))) and.push({ endAt: { $gt: new Date(q.endAfter) } });
  const search = String(q.search || '').trim().slice(0, 100);
  if (search) {
    const re = new RegExp(escRe(search), 'i');
    const hosts = dir.filter(p => re.test(p.name) || re.test(p.email)).map(p => oid(p.id)!);
    and.push({ $or: [{ title: re }, { 'externalInvitees.name': re }, { 'externalInvitees.email': re }, { 'source.label': re }, { hostUserId: { $in: hosts } }] });
  }
  return { $and: and };
}

export const listMeetings = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId);
  const filter = await buildFilter(a, c.q, dir);
  const limit = Math.min(200, Math.max(1, num(c.q.limit, 25))), page = Math.max(1, num(c.q.page, 1));
  const dirn = c.q.sortOrder === 'desc' ? -1 : 1;
  const by = ['title', 'status', 'startAt', 'endAt', 'createdAt'].includes(c.q.sortBy) ? c.q.sortBy : 'startAt';
  const L = await lookups(a.workspaceId, dir);
  let rows: any[], total: number;
  if (c.q.sortBy === 'host') {
    const all: any[] = await Meeting.find(filter).limit(5000).lean();
    all.sort((x, y) => (L.people.get(String(x.hostUserId))?.name || '').localeCompare(L.people.get(String(y.hostUserId))?.name || '') * dirn);
    total = all.length; rows = all.slice((page - 1) * limit, page * limit);
  } else {
    [rows, total] = await Promise.all([Meeting.find(filter).sort({ [by]: dirn, _id: dirn }).skip((page - 1) * limit).limit(limit).lean() as any, Meeting.countDocuments(filter)]);
  }
  return { data: { items: rows.map(m => present(m, L)), pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } } };
});

export const getMeeting = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId);
  const m = await visibleMeeting(a, c.params.id, dir);
  return { data: present(m.toObject(), await lookups(a.workspaceId, dir)) };
});

export const checkAvailability = handle(async (c) => {
  const a = await ctxActor(c);
  need(a, 'create', 'view_own', 'view_team', 'view_all');
  const s = Date.parse(c.q.startAt), e = Date.parse(c.q.endAt);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) throw E.invalid({ startAt: 'Choose a valid start and end.' });
  const hostId = oid(c.q.hostUserId) || a.userId;
  const people = await directory(a.workspaceId);
  if (!people.some(p => p.id === String(hostId))) throw E.notFound('That person is not in this workspace.');
  if (c.q.excludeMeetingId) await visibleMeeting(a, c.q.excludeMeetingId, people);
  const requestedType: any = oid(c.q.meetingTypeId) ? await MeetingType.findOne({ _id: oid(c.q.meetingTypeId), workspaceId: a.workspaceId }).lean() : null;
  const conflicts = await conflictsFor(a.workspaceId, { bufferBefore: requestedType?.bufferBeforeMinutes, bufferAfter: requestedType?.bufferAfterMinutes, hostId, participantIds: list(c.q.participantUserIds).map(oid).filter(Boolean), startMs: s, endMs: e, excludeMeetingId: oid(c.q.excludeMeetingId) });
  const allowed = await visibility(a, widestScope(a)).catch(() => ({ _id: null }));
  const visibleIds = new Set((await Meeting.find({ workspaceId: a.workspaceId, $and: [allowed, { _id: { $in: conflicts.map(x => oid(x.id)).filter(Boolean) } }] }).select('_id').lean()).map(x => String(x._id)));
  const safeConflicts = conflicts.map(x => visibleIds.has(x.id) ? x : { startAt: x.startAt, endAt: x.endAt, title: 'Busy' });
  const inside = await withinAvailability(a.workspaceId, hostId, s, e, await workspaceTz(a.workspaceId));
  const checkIds = list(c.q.participantUserIds).map(oid).filter(Boolean);
  const unconnectedUsers = await notConnected(a.workspaceId, [hostId, ...checkIds], people);
  const warnings: any[] = [];
  if (!inside) warnings.push({ code: 'OUTSIDE_AVAILABILITY', message: "This time is outside the host's working hours." });
  if (conflicts.length) warnings.push({ code: 'MEETING_CONFLICT', message: `${conflicts.length === 1 ? 'The host has' : `${conflicts.length} meetings overlap`} another meeting at this time.` });
  return { data: { available: !conflicts.length && inside, withinAvailability: inside, conflicts: safeConflicts, warnings, unconnectedUsers } };
});

// ── Create ────────────────────────────────────────────────────────────────────────────────
export const createMeeting = handle(async (c) => {
  const a = await ctxActor(c); need(a, 'create');
  const b = c.body, fields: Record<string, string> = {};
  const title = String(b.title || '').trim();
  if (!title) fields.title = 'Add a title.'; else if (title.length > 160) fields.title = 'Keep the title under 160 characters.';
  const type: any = b.meetingTypeId ? await MeetingType.findOne({ _id: oid(b.meetingTypeId) || undefined, workspaceId: a.workspaceId }).lean() : null;
  if (b.meetingTypeId && !type) fields.meetingTypeId = 'That meeting type no longer exists.';
  if (!isValidTimeZone(b.timezone)) fields.timezone = 'Choose a valid timezone.';
  const s = Date.parse(b.startAt); if (!Number.isFinite(s)) fields.startAt = 'Choose a start time.';
  let e = Date.parse(b.endAt);
  if (!Number.isFinite(e) && Number.isFinite(s) && type) e = s + type.durationMinutes * MIN;
  if (!Number.isFinite(e) || e <= s) fields.endAt = 'The end must be after the start.'; else if (e - s > 24 * 60 * MIN) fields.endAt = "A meeting can't be longer than 24 hours.";
  const dir = await directory(a.workspaceId); const known = new Set(dir.map(p => p.id));
  const hostId = oid(b.hostUserId) || a.userId;
  if (!known.has(String(hostId))) fields.hostUserId = 'Choose a host.';
  else if (String(hostId) !== String(a.userId) && !(can(a, 'update_all') || can(a, 'view_team') || can(a, 'view_all'))) throw E.forbidden("You can't schedule meetings for other people.");
  if (b.externalInvitees !== undefined && (!Array.isArray(b.externalInvitees) || b.externalInvitees.some((i: any) => !i || typeof i !== 'object'))) throw E.invalid({ externalInvitees: 'Provide a list of valid invitees.' });
  const rawInv = Array.isArray(b.externalInvitees) ? b.externalInvitees : [];
  if (rawInv.length > 100) fields.externalInvitees = 'Too many invitees.';
  rawInv.forEach((i: any, n: number) => { if (!EMAIL.test(String(i?.email || '').trim())) fields[`externalInvitees.${n}.email`] = 'Enter a valid email address.'; });
  const loc = normalizeLocation(b.location, type); validateLocation(loc, fields);
  if (b.reminders !== undefined && (!Array.isArray(b.reminders) || b.reminders.some((r: any) => !r || !['email', 'in_app'].includes(r.channel)))) throw E.invalid({ reminders: 'Choose email or in-app reminders.' });
  const reminderKeys=new Set<string>();
  const reminders = (Array.isArray(b.reminders) ? b.reminders : []).map((r: any) => ({ channel: r?.channel === 'in_app' ? 'in_app' : 'email', minutesBefore: Number(r?.minutesBefore) })).filter(r=>{const key=r.channel+':'+r.minutesBefore;if(reminderKeys.has(key))return false;reminderKeys.add(key);return true;});
  if (reminders.some((r: any) => !Number.isInteger(r.minutesBefore) || r.minutesBefore < 0 || r.minutesBefore > 60 * 24 * 30)) fields.reminders = 'Choose valid reminder times.';
  if (Object.keys(fields).length) throw E.invalid(fields);

  const participants = [...new Set(list(b.internalParticipantUserIds))].filter(i => i !== String(hostId) && known.has(i)).map(i => oid(i)!);
  const conflicts = await conflictsFor(a.workspaceId, { hostId, participantIds: participants, startMs: s, endMs: e, bufferBefore: type?.bufferBeforeMinutes, bufferAfter: type?.bufferAfterMinutes });
  if (conflicts.length && !b.allowConflict) throw E.conflict('The selected time conflicts with another meeting.', { conflicts: conflicts.map(x => ({ startAt: x.startAt, endAt: x.endAt, title: 'Busy' })) });

  const _id = new mongoose.Types.ObjectId();
  const src = b.source?.module ? { module: String(b.source.module).slice(0, 40), recordType: b.source.recordType || null, recordId: b.source.recordId ? String(b.source.recordId) : null, label: b.source.label ? String(b.source.label).slice(0, 200) : null } : null;
  await Meeting.create({
    _id, workspaceId: a.workspaceId, title, description: htmlToText(b.description).slice(0, 10000), meetingTypeId: type?._id || null, hostUserId: hostId,
    internalParticipantUserIds: participants, externalInvitees: inviteesFrom(_id, rawInv), startAt: new Date(s), endAt: new Date(e), timezone: b.timezone,
    status: 'scheduled', location: loc, source: src, reminders, origin: 'internal', createdBy: a.userId, updatedBy: a.userId,
    calendar: { syncStatus: loc.type === 'google_meet' ? 'pending' : 'not_applicable' },
  });
  await log(a, a.workspaceId, _id, 'meeting.created', 'Meeting scheduled', { conflictOverridden: !!conflicts.length });
  await syncMeeting(_id);
  await notifyMeeting((rawInv.length ? 'meeting_invitation' : 'meeting_confirmation'), _id, a.userId);
  const m: any = await Meeting.findById(_id).lean();
  const failed = m.calendar?.syncStatus === 'failed';
  const unconnectedUsers = await notConnected(a.workspaceId, [hostId, ...participants], dir);
  return { status: 201, data: { ...present(m, await lookups(a.workspaceId, dir)), unconnectedUsers }, meta: failed ? { warnings: [{ code: 'CALENDAR_SYNC_FAILED', message: "The meeting was saved but Google Calendar couldn't be updated." }] } : {} };
}, { idempotent: true });

// ── Update / lifecycle ────────────────────────────────────────────────────────────────────
export const updateMeeting = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId);
  const m = await visibleMeeting(a, c.params.id, dir);
  if (!canEdit(a, m)) throw E.forbidden();
  const b = c.body;
  if (b.meetingTypeId !== undefined && b.meetingTypeId !== null && b.meetingTypeId !== '') {
    const mt: any = await MeetingType.findOne({ _id: oid(b.meetingTypeId) || undefined, workspaceId: a.workspaceId }).lean();
    if (!mt || (!mt.isActive && String(mt._id) !== String(m.meetingTypeId || ''))) throw E.invalid({ meetingTypeId: 'Choose an active meeting type available in this workspace.' });
  }
  if (!isOpen(m) && Object.keys(b).some(k => k !== 'description')) throw E.conflict("Completed or cancelled meetings can't be edited.");
  const fields: Record<string, string> = {};
  if (b.title !== undefined && !String(b.title).trim()) fields.title = 'Add a title.';
  if (b.title !== undefined && String(b.title).length > 160) fields.title = 'Keep the title under 160 characters.';
  const loc = b.location ? normalizeLocation({ ...m.location.toObject(), ...b.location }) : null;
  if (loc) validateLocation(loc, fields);
  if (b.externalInvitees !== undefined && (!Array.isArray(b.externalInvitees) || b.externalInvitees.length > 100 || b.externalInvitees.some((i: any) => !i || typeof i !== 'object'))) throw E.invalid({ externalInvitees: 'Provide up to 100 valid invitees.' });
  if (b.reminders !== undefined && (!Array.isArray(b.reminders) || b.reminders.some((r: any) => !r || !['email', 'in_app'].includes(r.channel) || !Number.isInteger(Number(r.minutesBefore)) || Number(r.minutesBefore) < 0 || Number(r.minutesBefore) > 43200))) fields.reminders = 'Choose valid reminder channels and whole times from 0 to 43200 minutes.';
  if (b.externalInvitees) (b.externalInvitees as any[]).forEach((i, n) => { if (!EMAIL.test(String(i?.email || '').trim())) fields[`externalInvitees.${n}.email`] = 'Enter a valid email address.'; });
  if (Object.keys(fields).length) throw E.invalid(fields);
  const incomingInv = b.externalInvitees?.map((i: any) => ({ name: String(i.name || '').trim(), email: String(i.email || '').trim().toLowerCase() }));
  const sameInv = JSON.stringify(incomingInv) === JSON.stringify(m.externalInvitees.map((i: any) => ({ name: i.name || '', email: i.email })));
  const known = new Set(dir.map(p => p.id));
  const participantIds = [...new Set(list(b.internalParticipantUserIds))]
    .filter(id => id !== String(m.hostUserId) && known.has(id));
  const currentParticipants = [...new Set(m.internalParticipantUserIds.map(String))].sort();
  const sameParticipants = JSON.stringify([...participantIds].sort()) === JSON.stringify(currentParticipants);
  const participantsChanged = b.internalParticipantUserIds !== undefined && !sameParticipants;
  if (!can(a, 'manage_participants')) {
    if ((b.externalInvitees !== undefined && !sameInv) || (b.internalParticipantUserIds !== undefined && !sameParticipants)) throw E.forbidden();
    delete b.externalInvitees; delete b.internalParticipantUserIds;
  }
  if (participantsChanged) {
    const alreadyInvited = new Set(currentParticipants);
    const newParticipants = participantIds.filter(id => !alreadyInvited.has(id)).map(oid);
    const conflicts = newParticipants.length ? await conflictsFor(a.workspaceId, { hostId: null, participantIds: newParticipants, startMs: +m.startAt, endMs: +m.endAt, excludeMeetingId: m._id }) : [];
    if (conflicts.length) throw E.conflict('A participant is busy at this time.');
  }
  const changed: string[] = [];
  const syncNeeded: string[] = [];
  if (b.title !== undefined) { m.title = String(b.title).trim(); changed.push('title'); syncNeeded.push('t'); }
  if (b.meetingTypeId !== undefined) { const typeId = b.meetingTypeId ? oid(b.meetingTypeId) : null; if (String(typeId || '') !== String(m.meetingTypeId || '')) { m.meetingTypeId = typeId; changed.push('meeting type'); } }
  if (b.description !== undefined) { m.description = htmlToText(b.description).slice(0, 10000); changed.push('description'); syncNeeded.push('d'); }
  if (participantsChanged) { m.internalParticipantUserIds = participantIds.map(id => oid(id)!); changed.push('participants'); syncNeeded.push('p'); }
  let addedInvitees = false;
  if (b.externalInvitees && !sameInv) {
    const before = new Set((m.externalInvitees || []).map((i: any) => i.email));
    m.externalInvitees = inviteesFrom(m._id, b.externalInvitees, m.externalInvitees as any) as any;
    addedInvitees = m.externalInvitees.some((i: any) => !before.has(i.email));
    changed.push('invitees'); syncNeeded.push('i');
  }
  if (loc) { m.location = { ...loc, joinUrl: loc.type === 'google_meet' ? m.location.joinUrl : null } as any; changed.push('location'); syncNeeded.push('l'); }
  if (b.reminders) { const seen=new Set();m.reminders = (b.reminders as any[]).filter(r=>{const key=`${r.channel}:${Number(r.minutesBefore)}`;if(seen.has(key))return false;seen.add(key);return true;}).map(r => {
    const old=m.reminders.find((v:any)=>v.channel===r.channel && v.minutesBefore===Number(r.minutesBefore));
    return {channel:r.channel,minutesBefore:Number(r.minutesBefore),...(old?.sentAt?{sentAt:old.sentAt}:{}),...(old?.claimedAt?{claimedAt:old.claimedAt}:{})};
  }) as any; changed.push('reminders'); }
  if (b.source !== undefined) { m.source = b.source?.module ? { module: b.source.module, recordType: b.source.recordType || null, recordId: b.source.recordId || null, label: b.source.label || null } as any : null; changed.push('source'); }
  m.updatedBy = a.userId; m.version = (m.version || 0) + 1;
  await m.save();
  await log(a, a.workspaceId, m._id, 'meeting.updated', `Updated ${changed.join(', ') || 'details'}`, { changed });
  if (syncNeeded.length) await syncMeeting(m._id);
  if (isOpen(m) && changed.some(k=>['title','description','location','participants','invitees'].includes(k))) await notifyMeeting(addedInvitees?'meeting_invitation':'meeting_updated',m._id,a.userId);
  const fresh: any = await Meeting.findById(m._id).lean();
  return { data: present(fresh, await lookups(a.workspaceId, dir)) };
});

export const rescheduleMeeting = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId);
  const m = await visibleMeeting(a, c.params.id, dir);
  if (!canEdit(a, m)) throw E.forbidden();
  if (!isOpen(m)) throw E.conflict('Only open meetings can be rescheduled. Create a follow-up instead.');
  const b = c.body;
  let s = Date.parse(b.startAt); let e = Date.parse(b.endAt);
  if (!Number.isFinite(s)) throw E.invalid({ startAt: 'Choose a new start time.' });
  if (!Number.isFinite(e)) e = s + (+m.endAt - +m.startAt);
  if (e <= s) throw E.invalid({ endAt: 'The end must be after the start.' });
  if (e-s>(m.calendar?.allDay?366*DAY:24*60*MIN)) throw E.invalid({endAt:m.calendar?.allDay?'Keep an all-day event within one year.':"A meeting can't be longer than 24 hours."});
  const tz = b.timezone || m.timezone;
  if (!isValidTimeZone(tz)) throw E.invalid({ timezone: 'Choose a valid timezone.' });
  const mt: any = m.meetingTypeId ? await MeetingType.findById(m.meetingTypeId).lean() : null;
  const conflicts = await conflictsFor(a.workspaceId, { hostId: m.hostUserId, participantIds: m.internalParticipantUserIds, startMs: s, endMs: e, excludeMeetingId: m._id, bufferBefore: mt?.bufferBeforeMinutes, bufferAfter: mt?.bufferAfterMinutes });
  if (conflicts.length && !b.allowConflict) throw E.conflict('The selected time conflicts with another meeting.', { conflicts: conflicts.map(x => ({ startAt: x.startAt, endAt: x.endAt, title: 'Busy' })) });
  const prev = { startAt: m.startAt.toISOString(), endAt: m.endAt.toISOString(), timezone: m.timezone };
  m.startAt = new Date(s); m.endAt = new Date(e); m.timezone = tz;
  if(m.calendar?.allDay){m.calendar.startDate=dateKeyOf(m.startAt,tz);m.calendar.endDate=dateKeyOf(m.endAt,tz);} m.updatedBy = a.userId; m.version = (m.version || 0) + 1;
  (m.reminders as any[]).forEach(r => { r.sentAt = undefined; r.claimedAt = undefined; }); // a moved meeting gets its reminders again
  await m.save();
  await log(a, a.workspaceId, m._id, 'meeting.rescheduled', 'Meeting rescheduled', { from: prev, to: { startAt: m.startAt.toISOString(), endAt: m.endAt.toISOString(), timezone: tz }, reason: b.reason || null });
  await syncMeeting(m._id);
  await notifyMeeting('meeting_rescheduled', m._id, a.userId, { reason: b.reason });
  return { data: present((await Meeting.findById(m._id).lean()) as any, await lookups(a.workspaceId, dir)) };
}, { idempotent: true });

export const cancelMeeting = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId);
  const m = await visibleMeeting(a, c.params.id, dir);
  if (!canCancel(a, m)) throw E.forbidden();
  if (!isOpen(m)) throw E.conflict('This meeting is already closed.');
  m.status = 'cancelled'; m.cancelledAt = new Date(); m.cancelReason = c.body.reason ? String(c.body.reason).slice(0, 500) : undefined; m.updatedBy = a.userId; m.version = (m.version || 0) + 1;
  await m.save();
  await log(a, a.workspaceId, m._id, 'meeting.cancelled', `Meeting cancelled${m.cancelReason ? ` — ${m.cancelReason}` : ''}`, { reason: m.cancelReason || null });
  await syncMeeting(m._id, 'delete');
  await notifyMeeting('meeting_cancelled', m._id, a.userId, { reason: m.cancelReason });
  return { data: present((await Meeting.findById(m._id).lean()) as any, await lookups(a.workspaceId, dir)) };
});

async function closeMeeting(c: Ctx, status: 'completed' | 'no_show') {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId);
  const m = await visibleMeeting(a, c.params.id, dir);
  if (!(can(a, 'update_all') || (can(a, 'update_own') && isOwnMeeting(a, m)))) throw E.forbidden();
  if (!isOpen(m)) throw E.conflict('This meeting is already closed.');
  if (+m.endAt > Date.now()) throw E.conflict('An outcome can only be recorded after the meeting has ended.');
  m.status = status; m.updatedBy = a.userId; m.version = (m.version || 0) + 1;
  if (status === 'completed') m.completedAt = new Date();
  await m.save();
  m.outcomeNote = String(c.body.outcomeNote || '').slice(0, 10000); m.outcomeAt = new Date(); m.outcomeBy = a.userId;
  await m.save();
  await log(a, a.workspaceId, m._id, status === 'completed' ? 'meeting.completed' : 'meeting.no_show', status === 'completed' ? 'Marked as completed' : 'Marked as no-show', { who: c.body.who || null, outcomeNote: m.outcomeNote });
  return { data: present((await Meeting.findById(m._id).lean()) as any, await lookups(a.workspaceId, dir)) };
}
export const completeMeeting = handle((c) => closeMeeting(c, 'completed'));
export const noShowMeeting = handle((c) => closeMeeting(c, 'no_show'));

export const retryCalendar = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId);
  const m = await visibleMeeting(a, c.params.id, dir);
  if (!(m.status === 'cancelled' ? canCancel(a, m) : canEdit(a, m))) throw E.forbidden();
  // Retry only incomplete host/member writes. The service skips successful calendars.
  await syncMeeting(m._id, m.status === 'cancelled' ? 'delete' : 'upsert', true);
  const fresh: any = await Meeting.findById(m._id).lean();
  if (fresh.calendar?.syncStatus === 'synced' || (fresh.memberCalendarSyncs || []).some((r:any)=>r.syncStatus === 'synced')) {
    await log(a, a.workspaceId, m._id, 'calendar.synced', 'Incomplete calendar syncs retried');
  }
  return { data: present(fresh, await lookups(a.workspaceId, dir)) };
});

export const acceptGoogleVersion=handle(async(c)=>{
  const a=await ctxActor(c),dir=await directory(a.workspaceId),m=await visibleMeeting(a,c.params.id,dir);
  if(!canEdit(a,m))throw E.forbidden();
  if(!m.calendar?.conflict)throw E.conflict('This meeting has no Google conflict to resolve.');
  await useGoogleVersion(m);
  return {data:present(await Meeting.findById(m._id).lean(),await lookups(a.workspaceId,dir))};
});

// ── Activities & notes ────────────────────────────────────────────────────────────────────
export const listActivities = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId); const m = await visibleMeeting(a, c.params.id, dir);
  const rows: any[] = await MeetingActivity.find({ meetingId: m._id }).sort({ createdAt: -1 }).limit(500).lean();
  const P = new Map(dir.map(p => [p.id, p]));
  return { data: rows.map(r => ({ id: String(r._id), meetingId: String(r.meetingId), actorUserId: r.actorUserId ? String(r.actorUserId) : null, actor: r.actorUserId ? brief(P.get(String(r.actorUserId))) : null, action: r.action, description: r.description, metadata: r.metadata || {}, createdAt: r.createdAt.toISOString() })) };
});
const notePresent = (n: any, P: Map<string, Person>) => ({ id: String(n._id), meetingId: String(n.meetingId), content: n.content, visibility: n.visibility, createdBy: String(n.createdBy), author: brief(P.get(String(n.createdBy))), createdAt: n.createdAt.toISOString(), updatedAt: n.updatedAt.toISOString() });
export const listNotes = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId); const m = await visibleMeeting(a, c.params.id, dir);
  const rows: any[] = await MeetingNote.find({ meetingId: m._id }).sort({ createdAt: -1 }).limit(500).lean();
  const P = new Map(dir.map(p => [p.id, p]));
  return { data: rows.map(n => notePresent(n, P)) };
});
export const addNote = handle(async (c) => {
  const a = await ctxActor(c); need(a, 'add_notes'); const dir = await directory(a.workspaceId); const m = await visibleMeeting(a, c.params.id, dir);
  const content = String(c.body.content || '').trim(); if (!content) throw E.invalid({ content: 'Write a note first.' });
  const n = await MeetingNote.create({ workspaceId: a.workspaceId, meetingId: m._id, content: content.slice(0, 10000), createdBy: a.userId });
  await log(a, a.workspaceId, m._id, 'note.added', 'Note added');
  return { status: 201, data: notePresent(n.toObject(), new Map(dir.map(p => [p.id, p]))) };
});
async function ownNote(a: Actor, c: Ctx) {
  const dir = await directory(a.workspaceId); const m = await visibleMeeting(a, c.params.id, dir);
  const n: any = await MeetingNote.findOne({ _id: oid(c.params.noteId) || undefined, meetingId: m._id });
  if (!n) throw new MeetingsError(404, 'MEETING_NOT_FOUND', 'That note no longer exists.');
  if (String(n.createdBy) !== String(a.userId) && !can(a, 'update_all')) throw E.forbidden();
  return { n, dir };
}
export const updateNote = handle(async (c) => {
  const a = await ctxActor(c); need(a, 'add_notes'); const { n, dir } = await ownNote(a, c);
  const content = String(c.body.content || '').trim(); if (!content) throw E.invalid({ content: 'Write a note first.' });
  n.content = content.slice(0, 10000); await n.save();
  return { data: notePresent(n.toObject(), new Map(dir.map((p: Person) => [p.id, p]))) };
});
export const deleteNote = handle(async (c) => {
  const a = await ctxActor(c); need(a, 'add_notes'); const { n } = await ownNote(a, c);
  await n.deleteOne(); return { data: { deleted: true } };
});

// ── Aggregates ────────────────────────────────────────────────────────────────────────────
export function totalsOf(ms: any[]) {
  const t: any = { total: ms.length, scheduled: 0, confirmed: 0, completed: 0, cancelled: 0, noShow: 0 };
  for (const m of ms) { if (m.status === 'no_show') t.noShow++; else t[m.status]++; }
  const held = t.completed + t.noShow;
  return { ...t, rates: { completion: held ? t.completed / held : null, noShow: held ? t.noShow / held : null, cancellation: t.total ? t.cancelled / t.total : null } };
}
export function byDayOf(ms: any[], fromMs: number, toMs: number, tz: string) {
  const rows = new Map<string, any>();
  const lastKey = dateKeyOf(new Date(toMs - 1), tz);
  for (let k = dateKeyOf(new Date(fromMs), tz), n = 0; k <= lastKey && n < 800; k = addDaysToKey(k, 1), n++) rows.set(k, { date: k, total: 0, completed: 0, cancelled: 0, noShow: 0 });
  for (const m of ms) { const r = rows.get(dateKeyOf(m.startAt, tz)); if (!r) continue; r.total++; if (m.status === 'completed') r.completed++; if (m.status === 'cancelled') r.cancelled++; if (m.status === 'no_show') r.noShow++; }
  return [...rows.values()];
}
function rangeOf(q: any, defFromDays: number, defToDays: number) {
  const now = Date.now();
  const to = q.to && !Number.isNaN(Date.parse(q.to)) ? Date.parse(q.to) : now + defToDays * DAY;
  const from = q.from && !Number.isNaN(Date.parse(q.from)) ? Date.parse(q.from) : now + defFromDays * DAY;
  return { from, to: Math.min(to, from + 366 * DAY) };
}
async function scoped(a: Actor, q: any, dir: Person[], from: number, to: number, extra: any = {}) {
  const f = await buildFilter(a, { ...q, status: undefined, from: new Date(from).toISOString(), to: new Date(to).toISOString(), scope: q.scope || widestScope(a) }, dir);
  return Meeting.find({ ...f, ...extra }).limit(20000).lean() as any as Promise<any[]>;
}

export const dashboardSummary = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId); const L = await lookups(a.workspaceId, dir);
  const tz = await workspaceTz(a.workspaceId); const { from, to } = rangeOf(c.q, -30, 30);
  const scope = c.q.scope || 'my';
  const ms = await scoped(a, { ...c.q, scope }, dir, from, to);
  const day = dayBounds(dateKeyOf(new Date(), tz), tz);
  const base = await buildFilter(a, { ...c.q, scope }, dir);
  const now = new Date();
  const open: any = { ...base, status: { $in: OPEN_STATUSES } };
  const [todays, next, upcomingWeek, syncFailed, noOutcome, awaiting] = await Promise.all([
    Meeting.find({ ...open, startAt: { $gte: day.start, $lt: day.end } }).sort({ startAt: 1 }).limit(50).lean() as any,
    Meeting.findOne({ ...open, endAt: { $gt: now } }).sort({ startAt: 1 }).lean() as any,
    Meeting.countDocuments({ ...open, startAt: { $gte: now, $lt: new Date(+now + 7 * DAY) } }),
    Meeting.countDocuments({ ...open, 'calendar.syncStatus': 'failed' }),
    Meeting.countDocuments({ ...open, endAt: { $lt: now } }),
    Meeting.countDocuments({ ...open, startAt: { $gt: now }, 'externalInvitees.responseStatus': 'needs_action' }),
  ]);
  return { data: {
    range: { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, timezone: tz, totals: totalsOf(ms),
    today: { count: todays.length, meetings: todays.map((m: any) => present(m, L)) }, next: next ? present(next, L) : null, upcomingWeek,
    needsAttention: { calendarSyncFailed: syncFailed, noOutcome, awaitingResponse: awaiting },
    byDay: byDayOf(ms, from, to, tz),
  } };
});

export const dashboardUpcoming = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId); const L = await lookups(a.workspaceId, dir);
  const f = await buildFilter(a, { ...c.q, status: 'scheduled,confirmed', from: c.q.from || new Date(Date.now() - 30 * MIN).toISOString(), scope: c.q.scope || 'my' }, dir);
  const rows: any[] = await Meeting.find(f).sort({ startAt: 1 }).limit(Math.min(50, num(c.q.limit, 8))).lean();
  return { data: rows.map(m => present(m, L)) };
});

async function reportBase(c: Ctx) {
  const a = await ctxActor(c); need(a, 'view_reports');
  const dir = await directory(a.workspaceId); const tz = await workspaceTz(a.workspaceId); const { from, to } = rangeOf(c.q, -30, 1);
  const ms = await scoped(a, c.q, dir, from, to);
  return { a, dir, tz, from, to, ms };
}
export const reportOverview = handle(async (c) => {
  const { a, dir, tz, from, to, ms } = await reportBase(c);
  const L = await lookups(a.workspaceId, dir); const org = await getSettings(a.workspaceId);
  const count = (fn: (m: any) => string) => { const mm = new Map<string, number>(); ms.forEach(x => { const k = fn(x); mm.set(k, (mm.get(k) || 0) + 1); }); return [...mm]; };
  const types = count(m => String(m.meetingTypeId || '')).map(([id, n]) => { const t = id ? L.types.get(id) : null; return { meetingTypeId: id || null, name: t?.name || 'No type', color: t?.color || '#94a3b8', count: n }; }).sort((x, y) => y.count - x.count);
  const labels: Record<string, string> = { crm: 'CRM', marketing: 'Marketing', support: 'Support', projects: 'Projects', hr: 'HR' };
  const sources = count(m => m.source?.module || 'manual').map(([module, n]) => ({ module, label: module === 'manual' ? 'Manual' : labels[module] || module.toUpperCase(), count: n })).sort((x, y) => y.count - x.count);
  const durs = ms.map(m => (+m.endAt - +m.startAt) / MIN);
  void org;
  return { data: { range: { from: new Date(from).toISOString(), to: new Date(to).toISOString() }, timezone: tz, totals: totalsOf(ms), byDay: byDayOf(ms, from, to, tz), byType: types, bySource: sources, avgDurationMinutes: durs.length ? Math.round(durs.reduce((x, y) => x + y, 0) / durs.length) : 0 } };
});
export const reportByHost = handle(async (c) => {
  const { dir, ms } = await reportBase(c);
  return { data: dir.map(p => ({ hostUserId: p.id, name: p.name, ...totalsOf(ms.filter(m => String(m.hostUserId) === p.id)) })).filter((r: any) => r.total > 0).sort((x: any, y: any) => y.total - x.total) };
});
export const reportByStatus = handle(async (c) => {
  const { ms } = await reportBase(c); const t: any = totalsOf(ms);
  return { data: [['scheduled', t.scheduled], ['confirmed', t.confirmed], ['completed', t.completed], ['cancelled', t.cancelled], ['no_show', t.noShow]].map(([status, count]) => ({ status, count })) };
});
// CSV cell with spreadsheet-formula neutralisation.
const csvCell = (v: any) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const reportExport = handle(async (c) => {
  const { a, dir, tz, ms } = await reportBase(c); const L = await lookups(a.workspaceId, dir);
  ms.sort((x, y) => +x.startAt - +y.startAt);
  const head = ['Title', 'Type', 'Host', 'Status', 'Start (UTC)', 'End (UTC)', 'Timezone', 'Invitees', 'Source'];
  const rows = ms.map(m => [m.title, m.meetingTypeId ? L.types.get(String(m.meetingTypeId))?.name : '', L.people.get(String(m.hostUserId))?.name, m.status, m.startAt.toISOString(), m.endAt.toISOString(), m.timezone, (m.externalInvitees || []).map((i: any) => i.email).join('; '), m.source?.label || 'Manual']);
  const csv = '﻿' + [head, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n');
  return { raw: { body: csv, contentType: 'text/csv', headers: { 'Content-Disposition': `attachment; filename="meetings-report-${dateKeyOf(new Date(), tz)}.csv"` } } };
});

// ── Support endpoints ─────────────────────────────────────────────────────────────────────
export const meta = handle(async (c) => {
  const a = await ctxActor(c); const dir = await directory(a.workspaceId); const s = await getSettings(a.workspaceId);
  const me = dir.find(p => p.id === String(a.userId));
  return { data: {
    me: me ? brief(me) : { id: String(a.userId), name: a.name, email: a.email }, organization: await orgInfo(a.workspaceId, s), workspaceTimezone: await workspaceTz(a.workspaceId, s), weekStart: s.weekStart ?? 1,
    defaultReminderMinutes: s.defaultReminderMinutes ?? [1440, 60], teams: await teamsOf(a.workspaceId), reminderOptions: [5, 10, 15, 30, 60, 120, 1440, 2880],
    permissions: [...a.perms].filter(k => k !== 'manage_booking_pages' || bookingPagesEnabled()).map(k => `meetings.${k}`),
    sourceModules: { crm: { label: 'CRM' }, marketing: { label: 'Marketing' }, support: { label: 'Support' }, projects: { label: 'Projects' }, hr: { label: 'HR' } },
    featureFlags: { googleCalendar: googleConfigured(), reports: can(a, 'view_reports'), ...(bookingPagesEnabled() ? { bookingPages: true } : {}) }, publicBaseUrl: publicBase(),
  } };
});
export const people = handle(async (c) => {
  const a = await ctxActor(c);
  if (!a.perms.size) throw E.forbidden();
  const dir = await directory(a.workspaceId);
  const conns: any[] = await CalendarConnection.find({ workspaceId: a.workspaceId, status: 'connected' }).select('userId').lean();
  const on = new Set(conns.map(x => String(x.userId)));
  const s = String(c.q.search || '').toLowerCase();
  return { data: dir.filter(p => !s || p.name.toLowerCase().includes(s) || p.email.toLowerCase().includes(s)).slice(0, Math.min(100, num(c.q.limit, 20))).map(p => ({ ...brief(p), teamIds: p.teamIds, calendarConnected: on.has(p.id) })) };
});
const settingsOut = (s: any) => ({ defaultTimezone: s.defaultTimezone || null, weekStart: s.weekStart ?? 1, defaultReminderMinutes: s.defaultReminderMinutes || [1440, 60] });
export const getSettingsH = handle(async (c) => { const a = await ctxActor(c); const s = await getSettings(a.workspaceId); return { data: { ...settingsOut(s), defaultTimezone: await workspaceTz(a.workspaceId, s) } }; });
export const putSettings = handle(async (c) => {
  const a = await ctxActor(c); need(a, 'manage_settings'); const b = c.body, f: Record<string, string> = {}, set: any = {};
  if (b.defaultTimezone !== undefined) { if (!isValidTimeZone(b.defaultTimezone)) f.defaultTimezone = 'Choose a valid timezone.'; else set.defaultTimezone = b.defaultTimezone; }
  if (b.weekStart !== undefined) { if (![0, 1, 6].includes(Number(b.weekStart))) f.weekStart = 'Choose Sunday, Monday or Saturday.'; else set.weekStart = Number(b.weekStart); }
  if (b.defaultReminderMinutes !== undefined) { const r = (Array.isArray(b.defaultReminderMinutes) ? b.defaultReminderMinutes : []).map(Number); if (r.some((x: number) => !Number.isFinite(x) || x < 0)) f.defaultReminderMinutes = 'Choose valid reminder times.'; else set.defaultReminderMinutes = r; }
  if (Object.keys(f).length) throw E.invalid(f);
  await getSettings(a.workspaceId);
  const s = await MeetingSettings.findOneAndUpdate({ workspaceId: a.workspaceId }, { $set: set }, { returnDocument: 'after' }).lean();
  return { data: { ...settingsOut(s), defaultTimezone: await workspaceTz(a.workspaceId, s) } };
});
export const getNotificationPrefs = handle(async (c) => { const a = await ctxActor(c); return { data: await prefsOf(a.workspaceId) }; });
export const putNotificationPrefs = handle(async (c) => {
  const a = await ctxActor(c); need(a, 'manage_settings');
  const cur = await prefsOf(a.workspaceId); const inc = c.body?.events && typeof c.body.events === 'object' ? c.body.events : {};
  for (const e of EVENTS) if (inc[e]) cur.events[e] = { inApp: inc[e].inApp !== false, email: inc[e].email !== false };
  await getSettings(a.workspaceId);
  await MeetingSettings.updateOne({ workspaceId: a.workspaceId }, { $set: { notificationEvents: cur.events } });
  return { data: cur };
});
void defaultPrefs;

export const participants = handle(async (c) => {
  const a = await ctxActor(c); need(a, 'manage_participants'); const dir = await directory(a.workspaceId);
  const f = await buildFilter(a, { scope: widestScope(a) }, dir);
  const ms: any[] = await Meeting.find(f).select('hostUserId internalParticipantUserIds externalInvitees status startAt').limit(20000).lean();
  const map = new Map<string, any>(); const P = new Map(dir.map(p => [p.id, p])); const now = Date.now();
  const touch = (key: string, base: any, m: any) => {
    const r = map.get(key) || { id: key, ...base, meetingsCount: 0, completed: 0, noShow: 0, lastMeetingAt: null, nextMeetingAt: null, lastMeetingId: null };
    r.meetingsCount++; if (m.status === 'completed') r.completed++; if (m.status === 'no_show') r.noShow++;
    const t = +m.startAt;
    if (t <= now && (!r.lastMeetingAt || t > Date.parse(r.lastMeetingAt))) { r.lastMeetingAt = m.startAt.toISOString(); r.lastMeetingId = String(m._id); }
    if (t > now && isOpen(m) && (!r.nextMeetingAt || t < Date.parse(r.nextMeetingAt))) r.nextMeetingAt = m.startAt.toISOString();
    map.set(key, r);
  };
  for (const m of ms) {
    for (const i of m.externalInvitees || []) touch(i.email, { type: 'external', name: i.name, email: i.email }, m);
    for (const id of [m.hostUserId, ...(m.internalParticipantUserIds || [])]) { const p = P.get(String(id)); if (p) touch(p.id, { type: 'internal', name: p.name, email: p.email }, m); }
  }
  const s = String(c.q.search || '').toLowerCase();
  const rows = [...map.values()].filter(r => (!c.q.type || r.type === c.q.type) && (!s || `${r.name} ${r.email}`.toLowerCase().includes(s))).sort((x, y) => y.meetingsCount - x.meetingsCount || String(x.name).localeCompare(String(y.name)));
  const limit = Math.min(100, Math.max(1, num(c.q.limit, 25))), page = Math.max(1, num(c.q.page, 1));
  return { data: { items: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / limit)) } } };
});
void isOwnMeeting;