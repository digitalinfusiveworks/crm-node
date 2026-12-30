import mongoose from 'mongoose';
import { BookingHold, bookingPagesEnabled } from '../models/MeetingBooking';
import { Meeting, MeetingType, AvailabilityProfile, CalendarConnection, MeetingUserSettings, OPEN_STATUSES } from '../models/Meetings';
import { MIN, DAY, dateKeyOf, addDaysToKey, isoDayOfKey, zonedToUtc } from '../utils/meetingsTime';
import { E } from '../utils/meetingsHttp';
import { googleBusy } from './meetingsGoogle';

type Oid = mongoose.Types.ObjectId;
export const includeStoredGoogleBusy = (origin: string | undefined, connectionId: any, activeConnectionIds: Set<string>) =>
  origin !== 'google' || activeConnectionIds.has(String(connectionId));

export interface SlotArgs {
  wid: Oid; hostIds: Oid[]; durationMinutes: number; bufferBefore?: number; bufferAfter?: number;
  fromMs: number; toMs: number; minNoticeMinutes?: number; windowDays?: number;
  availabilityProfileIds?: any[]; excludeMeetingId?: any; excludeHoldId?: any; defaultTz?: string; ignoreExternalBusy?: boolean;
}

export async function profileFor(wid: Oid, userId: any, profileIds?: any[]) {
  if (profileIds?.length) {
    const selected = await AvailabilityProfile.findOne({ workspaceId: wid, userId, _id: { $in: profileIds } }).sort({ isDefault: -1, createdAt: 1 }).lean();
    if (selected) return selected;
  }
  return AvailabilityProfile.findOne({ workspaceId: wid, userId }).sort({ isDefault: -1, createdAt: 1 }).lean() as any;
}

export async function personalBufferFor(wid: Oid, userId: any): Promise<number | null> {
  const settings = await MeetingUserSettings.findOne({ workspaceId: wid, userId }).select('bufferMinutes').lean();
  return settings?.bufferMinutes ?? null;
}

export function meetingBuffers(profile: any, before = 0, after = 0, personal: number | null = null) {
  // Apply one gap after the earlier event, rather than adding the same gap to
  // both ends and accidentally making a 5-minute choice require 10 minutes.
  if (personal !== null) return { before: 0, after: personal };
  return { before: Math.max(before, profile?.bufferBeforeMinutes || 0), after: Math.max(after, profile?.bufferAfterMinutes || 0) };
}

export function calendarEventForPerson(meeting: any, userId: any) {
  if (!meeting) return undefined;
  return String(meeting.hostUserId) === String(userId) ? meeting.calendar?.eventId :
    meeting.memberCalendarSyncs?.find((row: any) => String(row.ownerUserId) === String(userId))?.eventId;
}

export function activeHolds(wid: Oid, hostId: Oid, from: number, to: number, excludeId?: any) {
  return BookingHold.find({
    workspaceId: wid, hostUserId: hostId, expiresAt: { $gt: new Date() },
    busyFrom: { $lt: new Date(to) }, busyTo: { $gt: new Date(from) },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).lean();
}
async function busyIntervals(wid: Oid, hostId: Oid, fromMs: number, toMs: number, excludeId: any, personal: number | null) {
  const q: any = {
    workspaceId: wid, status: { $in: OPEN_STATUSES }, 'calendar.busy':{$ne:false},
    startAt: { $lt: new Date(toMs + DAY) }, endAt: { $gt: new Date(fromMs - DAY) },
    $or: [{ hostUserId: hostId }, { internalParticipantUserIds: hostId }],
  };
  if (excludeId) q._id = { $ne: excludeId };
  const rows: any[] = await Meeting.find(q).select('startAt endAt meetingTypeId origin calendar.connectionId').lean();
  const activeConnections=await CalendarConnection.find({workspaceId:wid,userId:hostId,status:'connected',useFreeBusy:true}).distinct('_id');
  const activeIds=new Set(activeConnections.map(String));
  const eligible=rows.filter(r=>includeStoredGoogleBusy(r.origin,r.calendar?.connectionId,activeIds));
  const typeIds = [...new Set(eligible.map(r => r.meetingTypeId).filter(Boolean).map(String))];
  const types: any[] = typeIds.length ? await MeetingType.find({ _id: { $in: typeIds } }).select('bufferBeforeMinutes bufferAfterMinutes').lean() : [];
  const tmap = new Map(types.map(t => [String(t._id), t]));
  const profile = await profileFor(wid, hostId);
  return eligible.map(r => {
    const t = r.meetingTypeId ? tmap.get(String(r.meetingTypeId)) : null;
    const { before: rb, after: ra } = meetingBuffers(profile, t?.bufferBeforeMinutes ?? 0, t?.bufferAfterMinutes ?? 0, personal);
    return { raw: [+r.startAt, +r.endAt] as [number, number], start: +r.startAt - rb * MIN, end: +r.endAt + ra * MIN };
  });
}

/** Free slots (UTC instants) for one or many hosts. The host's own timezone decides "9 to 5". */
export async function computeSlots(a: SlotArgs) {
  const out = new Map<number, { startAt: string; endAt: string; hostUserId: string }>();
  if (!Number.isInteger(a.durationMinutes) || a.durationMinutes < 5 || a.durationMinutes > 1440) throw E.invalid({ durationMinutes: 'Choose a whole duration from 5 to 1440 minutes.' });
  const now = Date.now();
  const earliest = now + (a.minNoticeMinutes || 0) * MIN;
  const latest = now + (a.windowDays ?? 365) * DAY;
  const step = a.durationMinutes <= 20 ? 15 : 30;
  const bb = a.bufferBefore || 0, ba = a.bufferAfter || 0;

  for (const hostId of a.hostIds) {
    const [profile, personal] = await Promise.all([profileFor(a.wid, hostId, a.availabilityProfileIds), personalBufferFor(a.wid, hostId)]);
    if (!profile) continue;
    const hostEarliest = Math.max(earliest, now + (profile.minimumNoticeMinutes || 0) * MIN);
    const hostLatest = Math.min(latest, now + (profile.bookingWindowDays ?? 365) * DAY);
    const { before: hostBB, after: hostBA } = meetingBuffers(profile, bb, ba, personal);
    const tz = profile.timezone || a.defaultTz || 'Asia/Kolkata';
    const busy = await busyIntervals(a.wid, hostId, a.fromMs, a.toMs, a.excludeMeetingId, personal);
    if (!a.ignoreExternalBusy) {
      const old: any = a.excludeMeetingId ? await Meeting.findById(a.excludeMeetingId).select('hostUserId calendar memberCalendarSyncs').lean() : null;
      const ext = await googleBusy(a.wid, hostId, new Date(a.fromMs - DAY), new Date(a.toMs + DAY), calendarEventForPerson(old, hostId));
      const externalBuffers = meetingBuffers(profile, 0, 0, personal);
      for (const b of ext) busy.push({ raw: [b.start, b.end], start: b.start - externalBuffers.before * MIN, end: b.end + externalBuffers.after * MIN });
    }
    const holds = bookingPagesEnabled() ? await activeHolds(a.wid, hostId, a.fromMs - hostBB * MIN, a.toMs + hostBA * MIN, a.excludeHoldId) : [];
    const dayCount: Record<string, number> = {};
    for (const b of busy) { const k = dateKeyOf(new Date(b.raw[0]), tz); dayCount[k] = (dayCount[k] || 0) + 1; }
    const first = addDaysToKey(dateKeyOf(new Date(a.fromMs), tz), -1);
    const last = addDaysToKey(dateKeyOf(new Date(a.toMs), tz), 1);
    for (let key = first; key <= last; key = addDaysToKey(key, 1)) {
      const ov = (profile.dateOverrides || []).find((o: any) => o.date === key);
      const rule = (profile.weeklyRules || []).find((r: any) => r.dayOfWeek === isoDayOfKey(key));
      const windows = ov ? (ov.isUnavailable ? [] : ov.windows || []) : rule?.windows || [];
      if (profile.maxMeetingsPerDay && (dayCount[key] || 0) >= profile.maxMeetingsPerDay) continue;
      for (const w of windows) {
        const ws = zonedToUtc(key, w.start, tz), we = w.end === '24:00' ? zonedToUtc(addDaysToKey(key, 1), '00:00', tz) : zonedToUtc(key, w.end, tz);
        if (!ws || !we) continue; // wall time falls in a DST gap: skip rather than invent a slot
        const starts = new Set<number>();
        for (let s = +ws; s + a.durationMinutes * MIN <= +we; s += step * MIN) starts.add(s);
        // Include the precise end of a chosen gap, even for custom values such
        // as 7 minutes that do not fall on the normal suggestion grid.
        if (personal !== null) {
          for (const b of busy) starts.add(Math.max(+ws, b.end + hostBB * MIN));
          for (const h of holds) starts.add(Math.max(+ws, +h.busyTo + hostBB * MIN));
        }
        for (const s of [...starts].sort((x, y) => x - y)) {
          const e = s + a.durationMinutes * MIN;
          if (e > +we || s < a.fromMs || e > a.toMs || s < hostEarliest || s > hostLatest) continue;
          const x = s - hostBB * MIN, y = e + hostBA * MIN;
          if (busy.some(b => x < b.end && b.start < y) || holds.some(h => x < +h.busyTo && +h.busyFrom < y)) continue;
          if (!out.has(s)) out.set(s, { startAt: new Date(s).toISOString(), endAt: new Date(e).toISOString(), hostUserId: String(hostId) });
        }
      }
    }
  }
  return [...out.values()].sort((p, q) => Date.parse(p.startAt) - Date.parse(q.startAt));
}

export async function slotIsFree(a: Omit<SlotArgs, 'fromMs' | 'toMs'>, startMs: number) {
  const slots = await computeSlots({ ...a, fromMs: startMs, toMs: startMs + a.durationMinutes * MIN });
  return slots.find(s => Date.parse(s.startAt) === startMs) || null;
}

export async function conflictsFor(wid: Oid, p: { hostId: any; participantIds?: any[]; startMs: number; endMs: number; excludeMeetingId?: any; bufferBefore?: number; bufferAfter?: number }) {
  const ids = [...new Set([p.hostId, ...(p.participantIds || [])].filter(Boolean).map(String))].map(i => new mongoose.Types.ObjectId(i));
  const found: any[] = [];
  for (const person of ids) {
    const [profile, personal] = await Promise.all([profileFor(wid, person), personalBufferFor(wid, person)]);
    const { before: bb, after: ba } = meetingBuffers(profile, p.bufferBefore || 0, p.bufferAfter || 0, personal);
    const from = p.startMs - bb * MIN, to = p.endMs + ba * MIN;
    const rows: any[] = await Meeting.find({ workspaceId: wid, status: { $in: OPEN_STATUSES }, 'calendar.busy':{$ne:false},
      ...(p.excludeMeetingId ? { _id: { $ne: p.excludeMeetingId } } : {}),
      startAt: { $lt: new Date(to + DAY) }, endAt: { $gt: new Date(from - DAY) },
      $or: [{ hostUserId: person }, { internalParticipantUserIds: person }] }).lean();
    const activeConnections=await CalendarConnection.find({workspaceId:wid,userId:person,status:'connected',useFreeBusy:true}).distinct('_id');
    const activeIds=new Set(activeConnections.map(String));
    const eligibleRows=rows.filter(r=>includeStoredGoogleBusy(r.origin,r.calendar?.connectionId,activeIds));
    for (let i = 0; i < eligibleRows.length; i++) {
      const r = eligibleRows[i];
      const type: any = r.meetingTypeId ? await MeetingType.findById(r.meetingTypeId).lean() : null;
      const { before: rb, after: ra } = meetingBuffers(profile, type?.bufferBeforeMinutes ?? 0, type?.bufferAfterMinutes ?? 0, personal);
      if (from < +r.endAt + ra * MIN && +r.startAt - rb * MIN < to && !found.some(x => x.id === String(r._id))) found.push({ id: String(r._id), title: r.title, startAt: r.startAt.toISOString(), endAt: r.endAt.toISOString(), hostUserId: String(r.hostUserId) });
    }
    if (bookingPagesEnabled() && (await activeHolds(wid, person, from, to)).length) found.push({ kind: 'hold', title: 'Busy', startAt: new Date(from).toISOString(), endAt: new Date(to).toISOString() });
    const old: any = p.excludeMeetingId ? await Meeting.findById(p.excludeMeetingId).select('hostUserId calendar memberCalendarSyncs').lean() : null;
    const externalBuffers = meetingBuffers(profile, 0, 0, personal);
    // Keep checking CRM conflicts when an attendee needs to reconnect. Host and booking checks remain required.
    const external = await googleBusy(
      wid, person, new Date(from - externalBuffers.after * MIN), new Date(to + externalBuffers.before * MIN),
      calendarEventForPerson(old, person), { allowReconnectRequired: String(person) !== String(p.hostId) },
    );
    const hasExternal=external.some((x: { start: number; end: number }) => from < x.end + externalBuffers.after * MIN && x.start - externalBuffers.before * MIN < to);
    const alreadyStored=eligibleRows.some(r=>r.origin==='google' && from < +r.endAt && +r.startAt < to);
    if (hasExternal && !alreadyStored) found.push({ kind: 'calendar', title: 'Calendar busy', startAt: new Date(from).toISOString(), endAt: new Date(to).toISOString() });
  }
  return found;
}

export async function withinAvailability(wid: Oid, hostId: any, startMs: number, endMs: number, defaultTz = 'Asia/Kolkata') {
  const profile = await profileFor(wid, hostId);
  if (!profile) return true;
  const tz = profile.timezone || defaultTz;
  const key = dateKeyOf(new Date(startMs), tz);
  if (dateKeyOf(new Date(endMs - 1), tz) !== key) return false;
  const ov = (profile.dateOverrides || []).find((o: any) => o.date === key);
  const windows = ov ? (ov.isUnavailable ? [] : ov.windows || []) : (profile.weeklyRules || []).find((r: any) => r.dayOfWeek === isoDayOfKey(key))?.windows || [];
  return windows.some((w: any) => {
    const ws = zonedToUtc(key, w.start, tz), we = w.end === '24:00' ? zonedToUtc(addDaysToKey(key, 1), '00:00', tz) : zonedToUtc(key, w.end, tz);
    return ws && we && startMs >= +ws && endMs <= +we;
  });
}

export async function connectionOf(wid: Oid, userId: any) {
  return CalendarConnection.findOne({ workspaceId: wid, userId, provider: 'google' }).lean() as any;
}
