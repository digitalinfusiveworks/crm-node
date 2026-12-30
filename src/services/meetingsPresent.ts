import mongoose from 'mongoose';
import { MeetingType } from '../models/Meetings';
import { Person, brief } from './meetingsAccess';

export interface Lookups { people: Map<string, Person>; types: Map<string, any>; }
export async function lookups(wid: mongoose.Types.ObjectId, dir: Person[]): Promise<Lookups> {
  const types: any[] = await MeetingType.find({ workspaceId: wid }).lean();
  return { people: new Map(dir.map(p => [p.id, p])), types: new Map(types.map(t => [String(t._id), t])) };
}
const iso = (d: any) => (d ? new Date(d).toISOString() : null);
const s = (v: any) => (v == null ? null : String(v));

export function present(m: any, L: Lookups) {
  const t = m.meetingTypeId ? L.types.get(String(m.meetingTypeId)) : null;
  const cal = m.calendar || {};
  return {
    id: String(m._id), title: m.title, description: m.description || '',
    meetingTypeId: s(m.meetingTypeId),
    meetingType: t ? { id: String(t._id), name: t.name, color: t.color, durationMinutes: t.durationMinutes } : null,
    hostUserId: String(m.hostUserId), host: brief(L.people.get(String(m.hostUserId))),
    internalParticipantUserIds: (m.internalParticipantUserIds || []).map(String),
    internalParticipants: (m.internalParticipantUserIds || []).map((i: any) => brief(L.people.get(String(i)))).filter(Boolean),
    externalInvitees: (m.externalInvitees || []).map((i: any) => ({ name: i.name || '', email: i.email, responseStatus: i.responseStatus })),
    startAt: iso(m.startAt), endAt: iso(m.endAt), timezone: m.timezone, inviteeTimezone: m.inviteeTimezone || null,
    status: m.status,
    outcomeNote: m.outcomeNote || '', outcomeAt: iso(m.outcomeAt), outcomeBy: s(m.outcomeBy),
    location: { type: m.location?.type, provider: m.location?.provider ?? null, joinUrl: m.location?.joinUrl ?? null, phoneNumber: m.location?.phoneNumber ?? null, physicalAddress: m.location?.physicalAddress ?? null, customUrl: m.location?.customUrl ?? null },
    source: m.source?.module ? { module: m.source.module, recordType: m.source.recordType ?? null, recordId: m.source.recordId ?? null, label: m.source.label ?? null } : null,
    calendar: { conflict:!!cal.conflict,allDay:!!cal.allDay,startDate:cal.startDate,endDate:cal.endDate,readOnly:!!cal.readOnly,recurring:!!cal.recurringEventId,provider: 'google', connectionId: s(cal.connectionId), calendarId: cal.calendarId ?? null, eventId: cal.eventId ?? null, accountEmail: cal.accountEmail ?? null, syncStatus: cal.syncStatus || 'not_applicable', lastError: cal.lastError ?? null, lastSyncedAt: iso(cal.lastSyncedAt) },
    memberCalendarSyncs: (m.memberCalendarSyncs || []).filter((r:any)=>(m.internalParticipantUserIds||[]).some((id:any)=>String(id)===String(r.ownerUserId))).map((r:any)=>({ ownerUserId:String(r.ownerUserId), ownerName:r.ownerName||'', connectionId:s(r.connectionId), accountEmail:r.accountEmail||null, calendarId:r.calendarId||null, eventId:r.eventId||null, etag:r.etag||null, syncStatus:r.syncStatus||'pending', lastSyncedAt:iso(r.lastSyncedAt), lastError:r.lastError||null })),
    calendarSyncStatus: cal.syncStatus || 'not_applicable',
    reminders: (m.reminders || []).map((r: any) => ({ channel: r.channel || 'email', minutesBefore: r.minutesBefore })),
    bookingAnswers: m.origin === 'booking_page' ? m.bookingAnswers || null : null,
    origin: m.origin, createdBy: String(m.createdBy), updatedBy: s(m.updatedBy),
    cancelledAt: iso(m.cancelledAt), cancelReason: m.cancelReason ?? null, completedAt: iso(m.completedAt),
    createdAt: iso(m.createdAt), updatedAt: iso(m.updatedAt), version: m.version || 0,
  };
}

export function normalizeLocation(loc: any = {}, type?: any) {
  const t = loc.type || type?.defaultLocationType || 'google_meet';
  return { type: t, provider: t === 'google_meet' ? 'google' : null, joinUrl: t === 'google_meet' && /^https:\/\/meet\.google\.com\/[a-z0-9-]+(?:[?#][^\s]*)?$/i.test(String(loc.joinUrl || '')) ? loc.joinUrl : null, phoneNumber: t === 'phone' ? loc.phoneNumber || null : null, physicalAddress: t === 'in_person' ? loc.physicalAddress || null : null, customUrl: t === 'custom_link' ? loc.customUrl || null : null };
}
export function validateLocation(loc: any, fields: Record<string, string>) {
  if (!['google_meet', 'phone', 'in_person', 'custom_link'].includes(loc.type)) fields['location.type'] = 'Choose a valid location.';
  if (loc.type === 'phone' && !String(loc.phoneNumber || '').trim()) fields['location.phoneNumber'] = 'Add the number to dial.';
  if (loc.type === 'in_person' && !String(loc.physicalAddress || '').trim()) fields['location.physicalAddress'] = 'Add the address.';
  if (loc.type === 'custom_link' && !/^https?:\/\/\S+$/i.test(String(loc.customUrl || '').trim())) fields['location.customUrl'] = 'Enter a link starting with http:// or https://.';
}
