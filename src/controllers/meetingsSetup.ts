import {syncGoogleConnection} from '../services/meetingsImport';
import mongoose from 'mongoose';
import { Meeting, MeetingType, AvailabilityProfile, CalendarConnection, MeetingUserSettings, LOCATION_TYPES, OPEN_STATUSES } from '../models/Meetings';
import { acquireMeetingWriteLock, handle, E, MeetingsError, oid, num, list, escRe, Ctx } from '../utils/meetingsHttp';
import { isValidTimeZone, MIN } from '../utils/meetingsTime';
import { actorOf, can, need, directory, brief, getSettings, workspaceTz, orgInfo, Actor, Person } from '../services/meetingsAccess';
import { computeSlots, profileFor } from '../services/meetingsEngine';
import { googleConfigured, signState, verifyState, authUrl, completeConnect, listCalendars, revoke, syncMeeting, resyncUpcomingMeetings } from '../services/meetingsGoogle';
import { publicBase } from '../services/meetingsAccess';

const actor = (c: Ctx) => actorOf(c.req);
const anyAccess = (a: Actor) => { if (!a.perms.size) throw E.forbidden(); };
const id = (x: any) => String(x);

// Any Meetings user can choose their own gap; workspace-admin rights are not needed.
export const getPersonalSettings = handle(async (c) => {
  const a = await actor(c); anyAccess(a);
  const settings = await MeetingUserSettings.findOne({ workspaceId: a.workspaceId, userId: a.userId }).lean();
  return { data: { userId: id(a.userId), bufferMinutes: settings?.bufferMinutes ?? null } };
});
export const putPersonalSettings = handle(async (c) => {
  const a = await actor(c); anyAccess(a);
  if (c.q.userId !== undefined || c.q.workspaceId !== undefined || c.body.userId !== undefined || c.body.workspaceId !== undefined) {
    throw E.forbidden('You can change only your own meeting buffer.');
  }
  const minutes = c.body.bufferMinutes;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
    throw E.invalid({ bufferMinutes: 'Choose a whole number from 0 to 1440 minutes. Use 0 for no buffer.' });
  }
  const settings = await MeetingUserSettings.findOneAndUpdate(
    { workspaceId: a.workspaceId, userId: a.userId }, { $set: { bufferMinutes: minutes } },
    { upsert: true, returnDocument: 'after', runValidators: true },
  ).lean();
  return { data: { userId: id(a.userId), bufferMinutes: settings!.bufferMinutes } };
});

// ── Meeting types ─────────────────────────────────────────────────────────────────────────
const typeOut = (t: any, count?: number) => ({
  id: id(t._id), name: t.name, description: t.description || '', durationMinutes: t.durationMinutes, bufferBeforeMinutes: t.bufferBeforeMinutes || 0, bufferAfterMinutes: t.bufferAfterMinutes || 0,
  defaultLocationType: t.defaultLocationType, defaultAgenda: t.defaultAgenda || '', defaultReminderMinutes: t.defaultReminderMinutes || [], isActive: t.isActive !== false, color: t.color || '#6d54f4',
  ...(count === undefined ? {} : { meetingsCount: count }),
});
function validateType(b: any, f: Record<string, string>) {
  if (!String(b.name || '').trim()) f.name = 'Give the type a name.';
  else if (String(b.name).length > 80) f.name = 'Keep the name under 80 characters.';
  const d = Number(b.durationMinutes); if (!Number.isInteger(d) || d < 5 || d > 480) f.durationMinutes = 'Choose a duration between 5 minutes and 8 hours.';
  if (b.defaultLocationType && !(LOCATION_TYPES as readonly string[]).includes(b.defaultLocationType)) f.defaultLocationType = 'Choose a valid location.';
  for (const k of ['bufferBeforeMinutes', 'bufferAfterMinutes']) if (b[k] !== undefined && !(Number(b[k]) >= 0 && Number(b[k]) <= 240)) f[k] = 'Enter 0 to 240 minutes.';
  if (b.defaultReminderMinutes !== undefined && (!Array.isArray(b.defaultReminderMinutes) || b.defaultReminderMinutes.some((x: any) => !Number.isInteger(Number(x)) || Number(x) < 0 || Number(x) > 43200))) f.defaultReminderMinutes = 'Choose whole reminder times from 0 to 43200 minutes.';
  if (b.color && !/^#[0-9a-f]{6}$/i.test(b.color)) f.color = 'Use a hex colour like #6d54f4.';
}
export const listTypes = handle(async (c) => {
  const a = await actor(c); anyAccess(a);
  const q: any = { workspaceId: a.workspaceId };
  if (c.q.includeArchived !== 'true') q.isActive = true;
  if (c.q.search) q.name = new RegExp(escRe(String(c.q.search).slice(0, 80)), 'i');
  const rows: any[] = await MeetingType.find(q).sort({ name: 1 }).lean();
  const counts: any[] = await Meeting.aggregate([{ $match: { workspaceId: a.workspaceId, meetingTypeId: { $in: rows.map(r => r._id) } } }, { $group: { _id: '$meetingTypeId', n: { $sum: 1 } } }]);
  const cm = new Map(counts.map(x => [id(x._id), x.n]));
  return { data: rows.map(t => typeOut(t, cm.get(id(t._id)) || 0)) };
});
export const getType = handle(async (c) => {
  const a = await actor(c); anyAccess(a);
  const t = await MeetingType.findOne({ _id: oid(c.params.id) || undefined, workspaceId: a.workspaceId }).lean();
  if (!t) throw new MeetingsError(404, 'MEETING_NOT_FOUND', 'That meeting type no longer exists.');
  return { data: typeOut(t) };
});
export const createType = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_types'); const f: Record<string, string> = {}; validateType(c.body, f); if (Object.keys(f).length) throw E.invalid(f);
  const b = c.body;
  const t = await MeetingType.create({ workspaceId: a.workspaceId, name: String(b.name).trim(), description: String(b.description || '').slice(0, 1000), durationMinutes: Number(b.durationMinutes), bufferBeforeMinutes: Number(b.bufferBeforeMinutes) || 0, bufferAfterMinutes: Number(b.bufferAfterMinutes) || 0, defaultLocationType: b.defaultLocationType || 'google_meet', defaultAgenda: String(b.defaultAgenda || '').slice(0, 5000), defaultReminderMinutes: list(b.defaultReminderMinutes).map(Number).filter(Number.isFinite), color: b.color || '#6d54f4' });
  return { status: 201, data: typeOut(t) };
});
export const updateType = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_types');
  const t: any = await MeetingType.findOne({ _id: oid(c.params.id) || undefined, workspaceId: a.workspaceId });
  if (!t) throw new MeetingsError(404, 'MEETING_NOT_FOUND', 'That meeting type no longer exists.');
  const merged = { ...t.toObject(), ...c.body }; const f: Record<string, string> = {}; validateType(merged, f); if (Object.keys(f).length) throw E.invalid(f);
  for (const k of ['name', 'description', 'durationMinutes', 'bufferBeforeMinutes', 'bufferAfterMinutes', 'defaultLocationType', 'defaultAgenda', 'defaultReminderMinutes', 'isActive', 'color']) if (c.body[k] !== undefined) t[k] = k === 'name' ? String(c.body[k]).trim() : c.body[k];
  await t.save(); return { data: typeOut(t.toObject()) };
});
export const deleteType = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_types');
  const t: any = await MeetingType.findOne({ _id: oid(c.params.id) || undefined, workspaceId: a.workspaceId });
  if (!t) throw new MeetingsError(404, 'MEETING_NOT_FOUND', 'That meeting type no longer exists.');
  const used = (await Meeting.exists({ workspaceId: a.workspaceId, meetingTypeId: t._id }));
  if (used) { t.isActive = false; await t.save(); return { data: { archived: true } }; }
  await t.deleteOne(); return { data: { deleted: true } };
});

// ── Availability ──────────────────────────────────────────────────────────────────────────
const DEFAULT_RULES = [1, 2, 3, 4, 5].map(d => ({ dayOfWeek: d, windows: [{ start: '09:00', end: '13:00' }, { start: '14:00', end: '18:00' }] }));
const availOut = (p: any) => ({
  id: id(p._id), userId: id(p.userId), name: p.name, timezone: p.timezone, weeklyRules: (p.weeklyRules || []).map((r: any) => ({ dayOfWeek: r.dayOfWeek, windows: (r.windows || []).map((w: any) => ({ start: w.start, end: w.end })) })),
  dateOverrides: (p.dateOverrides || []).map((o: any) => ({ id: id(o._id), date: o.date, isUnavailable: !!o.isUnavailable, windows: (o.windows || []).map((w: any) => ({ start: w.start, end: w.end })), reason: o.reason || '' })),
  minimumNoticeMinutes: p.minimumNoticeMinutes, bookingWindowDays: p.bookingWindowDays, bufferBeforeMinutes: p.bufferBeforeMinutes || 0, bufferAfterMinutes: p.bufferAfterMinutes || 0, maxMeetingsPerDay: p.maxMeetingsPerDay ?? null, isDefault: !!p.isDefault,
});
async function ensureProfile(a: Actor, userId: mongoose.Types.ObjectId) {
  let p: any = await profileFor(a.workspaceId, userId);
  if (!p) p = (await AvailabilityProfile.create({ workspaceId: a.workspaceId, userId, timezone: await workspaceTz(a.workspaceId), weeklyRules: DEFAULT_RULES, isDefault: true })).toObject();
  return p;
}
/** Who may read/write whose availability. Everyone with any Meetings access can read; writes need own/team. */
async function targetUser(c: Ctx, a: Actor, write: boolean, dir: Person[], from: 'q' | 'params' = 'q') {
  const raw = from === 'q' ? c.q.userId : c.params.userId;
  const uid = raw ? oid(raw) : a.userId;
  if (!uid || !dir.some(p => p.id === id(uid))) throw E.notFound('That person is not in this workspace.');
  const own = id(uid) === id(a.userId);
  if (write) { if (own ? !can(a, 'manage_availability_own') && !can(a, 'manage_availability_team') : !can(a, 'manage_availability_team')) throw E.forbidden(); }
  else if (!own) { if (!can(a, 'manage_availability_team') && !can(a, 'view_team') && !can(a, 'view_all')) throw E.forbidden(); }
  return uid;
}
const validHM = (s: any) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s) || s === '24:00';
function validateAvail(b: any, f: Record<string, string>) {
  if (b.weeklyRules !== undefined && (!Array.isArray(b.weeklyRules) || b.weeklyRules.some((r: any) => !r || !Array.isArray(r.windows)))) { f.weeklyRules = 'Provide valid working days and time windows.'; return; }
  if (b.timezone !== undefined && !isValidTimeZone(b.timezone)) f.timezone = 'Choose a valid timezone.';
  for (const r of b.weeklyRules || []) {
    if (!(Number.isInteger(r.dayOfWeek) && r.dayOfWeek >= 1 && r.dayOfWeek <= 7)) { f.weeklyRules = 'Days run from Monday (1) to Sunday (7).'; continue; }
    const ws = [...(r.windows || [])].sort((x: any, y: any) => (x.start > y.start ? 1 : -1));
    ws.forEach((w: any, n: number) => {
      if (!validHM(w.start) || !validHM(w.end) || w.start >= w.end) f[`weeklyRules.${r.dayOfWeek}.${n}`] = 'Each window must end after it starts.';
      else if (n && ws[n - 1].end > w.start) f[`weeklyRules.${r.dayOfWeek}.${n}`] = 'Windows can’t overlap.';
    });
  }
  for (const [k, max] of [['minimumNoticeMinutes', 60 * 24 * 90], ['bookingWindowDays', 730], ['bufferBeforeMinutes', 240], ['bufferAfterMinutes', 240]] as const) if (b[k] !== undefined && !(Number(b[k]) >= 0 && Number(b[k]) <= max)) f[k] = 'Enter a valid number.';
  if (b.maxMeetingsPerDay != null && !(Number.isInteger(Number(b.maxMeetingsPerDay)) && Number(b.maxMeetingsPerDay) >= 1)) f.maxMeetingsPerDay = 'Enter 1 or more, or leave empty.';
}
export const getAvailability = handle(async (c) => { const a = await actor(c); anyAccess(a); const dir = await directory(a.workspaceId); const uid = await targetUser(c, a, false, dir, c.params.userId ? 'params' : 'q'); return { data: availOut(await ensureProfile(a, uid)) }; });
export const putAvailability = handle(async (c) => {
  const a = await actor(c); const dir = await directory(a.workspaceId); const uid = await targetUser(c, a, true, dir);
  const f: Record<string, string> = {}; validateAvail(c.body, f); if (Object.keys(f).length) throw E.invalid(f);
  const p: any = await AvailabilityProfile.findById((await ensureProfile(a, uid))._id);
  for (const k of ['timezone', 'weeklyRules', 'minimumNoticeMinutes', 'bookingWindowDays', 'bufferBeforeMinutes', 'bufferAfterMinutes', 'maxMeetingsPerDay', 'name']) if (c.body[k] !== undefined) p[k] = c.body[k];
  await p.save(); return { data: availOut(p.toObject()) };
});
export const listProfiles = handle(async (c) => {
  const a = await actor(c); anyAccess(a); const dir = await directory(a.workspaceId); const uid = await targetUser(c, a, false, dir);
  await ensureProfile(a, uid);
  const rows: any[] = await AvailabilityProfile.find({ workspaceId: a.workspaceId, userId: uid }).sort({ isDefault: -1, createdAt: 1 }).lean();
  return { data: rows.map(availOut) };
});
export const addOverride = handle(async (c) => {
  const a = await actor(c); const dir = await directory(a.workspaceId); const uid = await targetUser(c, a, true, dir);
  const b = c.body, f: Record<string, string> = {};
  if (b.windows !== undefined && (!Array.isArray(b.windows) || b.windows.some((w: any) => !w))) throw E.invalid({ windows: 'Provide valid time windows.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') || Number.isNaN(Date.parse(b.date))) f.date = 'Choose a date.';
  if (!b.isUnavailable && !(b.windows || []).length) f.windows = 'Add at least one window, or mark the day unavailable.';
  (b.windows || []).forEach((w: any, n: number) => { if (!validHM(w.start) || !validHM(w.end) || w.start >= w.end) f[`windows.${n}`] = 'Each window must end after it starts.'; });
  if (Object.keys(f).length) throw E.invalid(f);
  const p: any = await AvailabilityProfile.findById((await ensureProfile(a, uid))._id);
  p.dateOverrides = (p.dateOverrides || []).filter((o: any) => o.date !== b.date).concat([{ date: b.date, isUnavailable: !!b.isUnavailable, windows: b.isUnavailable ? [] : b.windows, reason: String(b.reason || '').slice(0, 200) }]).sort((x: any, y: any) => (x.date > y.date ? 1 : -1));
  await p.save(); return { status: 201, data: availOut(p.toObject()) };
});
export const removeOverride = handle(async (c) => {
  const a = await actor(c); const dir = await directory(a.workspaceId); const uid = await targetUser(c, a, true, dir);
  const p: any = await AvailabilityProfile.findById((await ensureProfile(a, uid))._id);
  p.dateOverrides = (p.dateOverrides || []).filter((o: any) => id(o._id) !== c.params.id); await p.save();
  return { data: availOut(p.toObject()) };
});
export const hostSlots = handle(async (c) => {
  const a = await actor(c); anyAccess(a); const dir = await directory(a.workspaceId);
  const hostId = c.q.hostUserId ? oid(c.q.hostUserId) : a.userId;
  if (!hostId || !dir.some(p => p.id === id(hostId))) throw E.notFound('That person is not in this workspace.');
  const from = Date.parse(c.q.from), to = Date.parse(c.q.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw E.invalid({ from: 'Choose a valid range.' });
  if (to - from > 62 * 86400000) throw E.invalid({ to: 'Ask for 60 days or fewer at a time.' });
  const type: any = c.q.meetingTypeId ? await MeetingType.findOne({ _id: oid(c.q.meetingTypeId) || undefined, workspaceId: a.workspaceId }).lean() : null;
  const p: any = await profileFor(a.workspaceId, hostId);
  const slots = await computeSlots({ wid: a.workspaceId, hostIds: [hostId], durationMinutes: num(c.q.durationMinutes, type?.durationMinutes || 30), bufferBefore: type?.bufferBeforeMinutes ?? p?.bufferBeforeMinutes ?? 0, bufferAfter: type?.bufferAfterMinutes ?? p?.bufferAfterMinutes ?? 0, fromMs: from, toMs: to, minNoticeMinutes: p?.minimumNoticeMinutes || 0, windowDays: p?.bookingWindowDays || 365, defaultTz: await workspaceTz(a.workspaceId) });
  return { data: slots };
});

// ── Google Calendar integration ───────────────────────────────────────────────────────────
const connOut = (cn: any, u?: any) => ({
  id: cn?._id ? id(cn._id) : `cc_${id(u?.id)}`, provider: 'google', userId: id(cn?.userId || u?.id), user: u ? brief(u) : null,
  status: cn?.status || 'not_connected', providerAccountEmail: cn?.providerAccountEmail || null, selectedCalendarId: cn?.selectedCalendarId || null, useFreeBusy: cn?.useFreeBusy !== false,
  lastPulledAt:cn?.lastPulledAt?new Date(cn.lastPulledAt).toISOString():null,lastPullError:cn?.lastPullError || null,
  lastSyncAt: cn?.lastSyncAt ? new Date(cn.lastSyncAt).toISOString() : null, lastError: cn?.lastError || null,
}); // NOTE: token fields are never selected into the response.
const mine = (a: Actor) => CalendarConnection.findOne({ workspaceId: a.workspaceId, userId: a.userId, provider: 'google' }).select('-accessTokenEnc -refreshTokenEnc').lean() as any;
export const myIntegrations = handle(async (c) => { const a = await actor(c); need(a, 'manage_integrations_own', 'manage_integrations_org'); const dir = await directory(a.workspaceId); return { data: [connOut(await mine(a), dir.find(p => p.id === id(a.userId)))] }; });
export const orgIntegrations = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_integrations_org'); const dir = await directory(a.workspaceId);
  const rows: any[] = await CalendarConnection.find({ workspaceId: a.workspaceId, provider: 'google' }).select('-accessTokenEnc -refreshTokenEnc').lean();
  const by = new Map(rows.map(r => [id(r.userId), r]));
  return { data: dir.map(p => connOut(by.get(p.id) || { userId: p.id }, p)) };
});
export const connectGoogle = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_integrations_own');
  if (!googleConfigured()) throw new MeetingsError(503, 'CALENDAR_NOT_CONFIGURED', 'Google Calendar is not set up for this workspace yet. Ask your administrator to add the Google credentials.');
  const ret = typeof c.q.returnTo === 'string' && /^\/(?!\/)/.test(c.q.returnTo) ? c.q.returnTo : '/dashboard/meetings/integrations'; // same-site paths only: no open redirect
  return { data: { authUrl: authUrl(signState({ w: id(a.workspaceId), u: id(a.userId), r: ret })) } };
});
/** Browser redirect from Google — no bearer token; trust only the signed, expiring state. */
export async function googleCallback(req: any, res: any) {
  const back = (p: string, qs: string) => res.redirect(`${publicBase()}${p}${p.includes('?') ? '&' : '?'}${qs}`);
  const st = verifyState(String(req.query.state || ''));
  if (!st) return back('/dashboard/meetings/integrations', 'error=OAUTH_STATE_INVALID');
  const returnUrl = new URL(st.r || '/dashboard/meetings/integrations', 'https://local.invalid');
  returnUrl.searchParams.delete('connected'); returnUrl.searchParams.delete('error');
  const ret = returnUrl.pathname + returnUrl.search;
  if (req.query.error || !req.query.code) return back(ret, 'error=access_denied');
  const workspaceId = oid(st.w)!;
  const userId = oid(st.u)!;
  try {
    await completeConnect(workspaceId, userId, String(req.query.code));
  } catch (e: any) {
    console.error('[meetings/google] callback', { message: e?.message, code: e?.code, status: e?.status });
    return back(ret, 'error=CALENDAR_SYNC_FAILED');
  }
  void (async () => {
    const release = await acquireMeetingWriteLock(String(workspaceId));
    try { await resyncUpcomingMeetings(workspaceId, userId); }
    finally { await release(); }
  })().catch(e => console.error('[meetings/google] post-connect resync', e?.message));
  return back(ret, 'connected=google');
}
async function myConn(a: Actor) { const c: any = await CalendarConnection.findOne({ workspaceId: a.workspaceId, userId: a.userId, provider: 'google', status: 'connected' }); if (!c) throw E.calNotConnected(); return c; }
export const googleCalendars = handle(async (c) => { const a = await actor(c); need(a, 'manage_integrations_own'); const cn = await myConn(a); try { return { data: await listCalendars(cn) }; } catch { throw new MeetingsError(502, 'CALENDAR_SYNC_FAILED', 'Could not load your calendars from Google.'); } });
export const selectCalendar = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_integrations_own'); const cn = await myConn(a);
  if (c.body.calendarId) { let cals: any[] = []; try { cals = await listCalendars(cn); } catch { throw new MeetingsError(502, 'CALENDAR_SYNC_FAILED', 'Could not load your calendars from Google.'); } if (!cals.some(x => x.id === c.body.calendarId)) throw E.invalid({ calendarId: 'Choose one of your calendars.' }); cn.selectedCalendarId = c.body.calendarId; }
  if (c.body.useFreeBusy !== undefined) cn.useFreeBusy = !!c.body.useFreeBusy;
  await cn.save(); const dir = await directory(a.workspaceId); return { data: connOut(await mine(a), dir.find(p => p.id === id(a.userId))) };
});
export const disconnectGoogle = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_integrations_own');
  const cn: any = await CalendarConnection.findOne({ workspaceId: a.workspaceId, userId: a.userId, provider: 'google' });
  if (cn) { await revoke(cn); cn.status = 'not_connected'; cn.accessTokenEnc = undefined; cn.refreshTokenEnc = undefined; cn.tokenExpiresAt = undefined; cn.providerAccountEmail = undefined; cn.lastError = undefined; await cn.save(); }
  const dir = await directory(a.workspaceId); return { data: connOut(await mine(a), dir.find(p => p.id === id(a.userId))) };
});
export const syncGoogle = handle(async (c) => {
  const a = await actor(c); need(a, 'manage_integrations_own'); const connection=await myConn(a);
  let importFailed = false;
  try { await syncGoogleConnection(connection, { locked: true, from: c.body.from, to: c.body.to }); }
  catch (e: any) {
    if (e instanceof MeetingsError) throw e;
    importFailed = true;
  }
  const failed = await Meeting.find({
    workspaceId: a.workspaceId, hostUserId: a.userId, 'calendar.syncStatus': { $in: ['failed', 'disconnected'] },
    $or: [
      { status: { $in: OPEN_STATUSES }, endAt: { $gt: new Date() } },
      { status: 'cancelled', 'calendar.eventId': { $type: 'string' } },
    ],
  }).select('_id status').limit(50).lean();
  for (const m of failed) await syncMeeting(m._id, m.status === 'cancelled' ? 'delete' : 'upsert', true);
  await resyncUpcomingMeetings(a.workspaceId, a.userId, 200, failed.map(m => String(m._id)));
  const remaining = await Meeting.countDocuments({
    workspaceId: a.workspaceId,
    $or: [
      { hostUserId: a.userId, 'calendar.syncStatus': 'failed', $or: [
        { status: { $in: OPEN_STATUSES }, endAt: { $gt: new Date() } },
        { status: 'cancelled', 'calendar.eventId': { $type: 'string' } },
      ] },
      { status: { $in: OPEN_STATUSES }, endAt: { $gt: new Date() },
        internalParticipantUserIds: a.userId,
        memberCalendarSyncs: { $elemMatch: { ownerUserId: a.userId, syncStatus: 'failed' } } },
    ],
  });
  if (remaining) throw new MeetingsError(502, 'CALENDAR_SYNC_FAILED',
    `${remaining} CRM calendar updates still need attention. Review the affected meetings and retry.`);
  if (importFailed) throw new MeetingsError(502, 'CALENDAR_SYNC_FAILED',
    'CRM calendar updates were attempted, but Google events could not be imported. Please retry or reconnect.');
  await CalendarConnection.updateOne({ workspaceId: a.workspaceId, userId: a.userId, provider: 'google' }, { $set: { lastSyncAt: new Date() } });
  const dir = await directory(a.workspaceId); return { data: connOut(await mine(a), dir.find(p => p.id === id(a.userId))) };
});
void MIN; void getSettings;
