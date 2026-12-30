import crypto from 'crypto';
import { MeetingsError,acquireMeetingWriteLock } from '../utils/meetingsHttp';
import mongoose from 'mongoose';
import { CalendarConnection, CalendarSyncJob, Meeting, MeetingActivity } from '../models/Meetings';
import User from '../models/User';
import {dateKeyOf} from '../utils/meetingsTime';
import TeamMember from '../models/TeamMember';
import { encryptValue, decryptValue } from '../utils/encryption';
import { createActivityNotification } from './notificationService';
import { notifyMemberConnected } from './meetingsNotify';

// Google Calendar / Meet over plain HTTPS (no SDK). Everything degrades gracefully when the
// GOOGLE_* env vars are not set: the integration reports itself as unavailable, nothing throws,
// and a Meet link is NEVER fabricated — a meeting that wants Meet simply has no join link.
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/calendar/v3';
const SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.readonly', 'https://www.googleapis.com/auth/userinfo.email', 'openid'];

const realFetch: typeof fetch = (u, i) => fetch(u, { ...i, signal: i?.signal || AbortSignal.timeout(8000) }); // never hang a request on Google
let fetchImpl: typeof fetch = realFetch;
export const __setFetch = (f: typeof fetch | null) => { fetchImpl = f || realFetch; };

export const googleConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && redirectUri());
export const redirectUri = () => process.env.GOOGLE_REDIRECT_URI || (process.env.API_PUBLIC_URL ? `${process.env.API_PUBLIC_URL.replace(/\/+$/, '')}/api/v1/meetings/integrations/google/callback` : '');

// ── Signed OAuth state (HMAC + expiry): prevents CSRF and tampering with user/workspace ──
const stateKey = () => process.env.MEETINGS_OAUTH_STATE_SECRET || process.env.JWT_SECRET || '';
export function signState(p: { w: string; u: string; r?: string }): string {
  const body = Buffer.from(JSON.stringify({ ...p, exp: Date.now() + 10 * 60000, n: crypto.randomBytes(6).toString('hex') })).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', stateKey()).update(body).digest('base64url')}`;
}
export function verifyState(s: string): { w: string; u: string; r?: string } | null {
  const [body, sig] = String(s || '').split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', stateKey()).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}

export function authUrl(state: string) {
  const q = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, redirect_uri: redirectUri(), response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state });
  return `${AUTH}?${q}`;
}

async function tokenCall(params: Record<string, string>) {
  const r = await fetchImpl(TOKEN, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, client_secret: process.env.GOOGLE_CLIENT_SECRET!, ...params }) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) { const e: any = new Error(j.error_description || j.error || 'Google token request failed'); e.google = j.error; throw e; }
  return j;
}

export async function completeConnect(wid: mongoose.Types.ObjectId, uid: mongoose.Types.ObjectId, code: string) {
  const t = await tokenCall({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  const infoResponse = await fetchImpl('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${t.access_token}` } });
  const info: any = await infoResponse.json().catch(() => ({}));
  const email = String(info.email || '').trim().toLowerCase();
  if (!infoResponse.ok || !email || !t.access_token) throw new Error('Google account information could not be verified.');
  const prev = await CalendarConnection.findOne({ workspaceId: wid, userId: uid, provider: 'google' }).lean();
  const sameAccount = prev?.providerAccountEmail?.toLowerCase() === email;
  const refresh = t.refresh_token ? encryptValue(t.refresh_token) : sameAccount ? prev?.refreshTokenEnc : null;
  if (!refresh) throw new Error('Google did not grant offline access. Reconnect your calendar and allow access.');
  await CalendarConnection.findOneAndUpdate({ workspaceId: wid, userId: uid, provider: 'google' }, {
    $set: {
      status: 'connected', providerAccountEmail: email, accessTokenEnc: encryptValue(t.access_token),
      refreshTokenEnc: refresh, tokenExpiresAt: new Date(Date.now() + (t.expires_in || 3600) * 1000),
      lastError: null, lastSyncAt: new Date(), selectedCalendarId: (sameAccount && prev?.selectedCalendarId) || 'primary',
      ...(sameAccount ? {} : { lastPulledAt: null, lastPullError: null }),
    },
  }, { upsert: true });
}

/** One CRM notification when a user's Google connection breaks (not repeated on every failed refresh). */
async function notifyGoogleDisconnected(conn: any) {
  try {
    await createActivityNotification({
      emailCopy: false,
      workspaceId: String(conn.workspaceId),
      actorId: null,
      baseRecipientIds: [String(conn.userId)],
      event: 'meetings.google_disconnected',
      title: 'Google Calendar disconnected',
      message: 'Your Google account was disconnected, so meetings are no longer syncing with your calendar. Reconnect to resume syncing.',
      link: '/dashboard/meetings/integrations',
    });
  } catch (e: any) { console.error('[meetings/google] disconnect notification', e?.message); }
}

async function accessToken(conn: any): Promise<string> {
  if (conn.accessTokenEnc && conn.tokenExpiresAt && +conn.tokenExpiresAt - Date.now() > 60000) return decryptValue(conn.accessTokenEnc);
  if (!conn.refreshTokenEnc) throw Object.assign(new Error('Reconnect Google Calendar.'), { auth: true });
  try {
    const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: decryptValue(conn.refreshTokenEnc) });
    await CalendarConnection.updateOne({ _id: conn._id }, { $set: { accessTokenEnc: encryptValue(t.access_token), tokenExpiresAt: new Date(Date.now() + (t.expires_in || 3600) * 1000), status: 'connected', lastError: null } });
    return t.access_token;
  } catch (e: any) {
    if (e.google === 'invalid_grant') {
      const flagged = await CalendarConnection.updateOne({ _id: conn._id, status: { $ne: 'error' } }, { $set: { status: 'error', lastError: 'Google access was revoked. Reconnect to resume syncing.' } });
      if (flagged.modifiedCount) void notifyGoogleDisconnected(conn);
      else await CalendarConnection.updateOne({ _id: conn._id }, { $set: { lastError: 'Google access was revoked. Reconnect to resume syncing.' } });
      throw Object.assign(new Error('Google access was revoked. Reconnect to resume syncing.'), { auth: true });
    }
    throw e;
  }
}

export async function api(conn: any, path: string, init: RequestInit = {}) {
  const tok = await accessToken(conn);
  const r = await fetchImpl(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', ...(init.headers || {}) } });
  if (r.status === 204) return {};
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j?.error?.message || `Google Calendar error ${r.status}`), { status: r.status });
  return j;
}

export async function listCalendars(conn: any) {
  const j: any = await api(conn, '/users/me/calendarList?minAccessRole=writer');
  return (j.items || []).map((c: any) => ({ id: c.primary && conn.selectedCalendarId==='primary'?'primary':c.id, name: c.summaryOverride || c.summary, primary: !!c.primary }));
}
export async function revoke(conn: any) {
  try { const tok = conn.refreshTokenEnc ? decryptValue(conn.refreshTokenEnc) : conn.accessTokenEnc ? decryptValue(conn.accessTokenEnc) : null; if (tok) await fetchImpl(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tok)}`, { method: 'POST' }); } catch { /* best effort */ }
}

// ── Free/busy (cached 60s to reduce repeated availability requests) ───────────────
const fbCache = new Map<string, { at: number; v: Array<{ start: number; end: number }> }>();
export async function googleBusy(
  wid: mongoose.Types.ObjectId, userId: any, from: Date, to: Date, excludeEventId?: string,
  options: { allowReconnectRequired?: boolean } = {},
) {
  if (!googleConfigured()) return [];
  const conn: any = await CalendarConnection.findOne({ workspaceId: wid, userId, provider: 'google' }).lean();
  if (!conn || conn.status === 'not_connected' || conn.useFreeBusy === false) return [];
  if (conn.status !== 'connected') {
    if (options.allowReconnectRequired && conn.status === 'error') return [];
    throw new MeetingsError(503, 'CALENDAR_AVAILABILITY_UNAVAILABLE', 'Reconnect Google Calendar before checking availability.');
  }
  const key = `${conn._id}:${conn.selectedCalendarId}:${from.toISOString()}:${to.toISOString()}:${excludeEventId || ''}`;
  const hit = fbCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  try {
    const cal = conn.selectedCalendarId || 'primary';
    if (excludeEventId) {
      const busy: Array<{ start: number; end: number }> = []; let next = '';
      do {
        const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', maxResults: '2500', ...(next ? { pageToken: next } : {}) });
        const events: any = await api(conn, `/calendars/${encodeURIComponent(cal)}/events?${q}`);
        for (const ev of events.items || []) if (ev.id !== excludeEventId && ev.status !== 'cancelled' && ev.transparency !== 'transparent') {
          const start = Date.parse(ev.start?.dateTime || ev.start?.date), end = Date.parse(ev.end?.dateTime || ev.end?.date);
          if (Number.isFinite(start) && Number.isFinite(end)) busy.push({ start, end });
        }
        next = events.nextPageToken || '';
      } while (next);
      return busy;
    }
    const j: any = await api(conn, '/freeBusy', { method: 'POST', body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: cal }] }) });
    if (!j.calendars?.[cal] || j.calendars[cal].errors?.length) throw new Error('Calendar availability unavailable');
    const v = (j.calendars?.[cal]?.busy || []).map((b: any) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
    if (fbCache.size > 500) fbCache.clear();
    fbCache.set(key, { at: Date.now(), v });
    return v;
  } catch (error) {
    if (options.allowReconnectRequired && (error as { auth?: boolean })?.auth) return [];
    throw new MeetingsError(503, 'CALENDAR_AVAILABILITY_UNAVAILABLE', 'Google Calendar availability could not be checked. Please retry shortly.');
  }
}

// ── Event sync ────────────────────────────────────────────────────────────────────────────
const safeErr = (e: any) => (e?.auth ? e.message : 'Google Calendar returned an error. We will keep retrying.');
const emailOf = (value: any) => String(value || '').trim().toLowerCase();
/** Set MEETINGS_MEMBER_GUESTS=off to restore the previous behaviour (members get direct calendar copies only). */
const memberGuestsEnabled = () => String(process.env.MEETINGS_MEMBER_GUESTS || '').trim().toLowerCase() !== 'off';
// RSVP-only changes update Google's etag without changing organizer-owned data.
const googleWriteHash = (ev: any) => crypto.createHash('sha256').update(JSON.stringify([
  ev.summary || '', ev.description || '', ev.location || '', ev.start, ev.end,
  ev.status, ev.recurrence || [], ev.hangoutLink || '', ev.conferenceData || null,
  (ev.attendees || []).map((a: any) => emailOf(a.email)).sort(),
  ev.guestsCanModify, ev.guestsCanInviteOthers, ev.guestsCanSeeOtherGuests,
])).digest('hex');

/**
 * Guest list for the host's Google event.
 *
 * External guests are always listed. For Google Meet meetings the internal members' *connected Google
 * addresses* are listed too: Meet decides who may enter without "Ask to join" from the organizer's event
 * guest list (Restricted: only listed guests; Trusted: listed guests plus the host's own organization), so
 * a member who is only on a separate calendar copy has to be admitted by hand. The organizer's Meet access
 * policy is never touched. Every write uses sendUpdates=none, so listing a member does not send them a
 * Google invitation; the CRM email remains the only message they receive.
 * Members without a connected Google account are not listed (no verified Google identity), and non-Meet
 * meetings keep direct calendar copies because nothing needs admitting.
 */
async function meetingAttendees(m: any, hostEmail: string) {
  const host = emailOf(hostEmail);
  const emails = new Set<string>((m.externalInvitees || []).map((guest: any) => emailOf(guest.email)));
  const otherMembers = (m.internalParticipantUserIds || []).filter((id: any) => String(id) !== String(m.hostUserId));
  const wantsMemberGuests = memberGuestsEnabled() && m.location?.type === 'google_meet' && m.origin !== 'google' && otherMembers.length > 0;
  if (!emails.size && !wantsMemberGuests) return [];

  const ids = [...new Set([m.hostUserId, ...(m.internalParticipantUserIds || [])].filter(Boolean).map(String))];
  const [users, members, connections] = await Promise.all([
    User.find({ _id: { $in: ids } }).select('email').lean(),
    TeamMember.find({ _id: { $in: ids } }).select('email').lean(),
    CalendarConnection.find({ workspaceId: m.workspaceId, userId: { $in: ids }, provider: 'google',
      status: { $in: ['connected', 'error'] } }).select('userId status providerAccountEmail').lean(),
  ]);
  // An internal person is never treated as an external guest under their CRM or Google address.
  for (const address of [
    ...users.map(user => user.email),
    ...members.map(member => member.email),
    ...connections.map(connection => connection.providerAccountEmail),
  ]) emails.delete(emailOf(address));
  if (wantsMemberGuests) {
    const internal = new Set<string>((m.internalParticipantUserIds || []).map(String));
    internal.delete(String(m.hostUserId));
    for (const connection of connections as any[]) {
      if (connection.status === 'connected' && internal.has(String(connection.userId))) emails.add(emailOf(connection.providerAccountEmail));
    }
  }
  emails.delete(host);
  return [...emails].filter(email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)).map(email => ({ email }));
}

async function queueCalendarSync(m: any, op: 'upsert' | 'delete', lastError: string) {
  await CalendarSyncJob.updateOne(
    { meetingId: m._id, done: false },
    { $setOnInsert: { workspaceId: m.workspaceId, meetingId: m._id, attempts: 0, nextAttemptAt: new Date(Date.now() + 60000) }, $set: { op, lastError } },
    { upsert: true },
  );
}

/** Create, update or delete the Google event and record the result. */
async function syncHostMeeting(meetingId: any, op: 'upsert' | 'delete' = 'upsert'): Promise<void | 'deferred'> {
  const m: any = await Meeting.findById(meetingId);
  if (!m) return;
  const wantsMeet = m.location?.type === 'google_meet';
  const set = (c: any) => Meeting.updateOne({ _id: m._id }, { $set: Object.fromEntries(Object.entries(c).map(([k, v]) => [k.startsWith('location') ? k : `calendar.${k}`, v])) });
  const conn: any = googleConfigured() ? await CalendarConnection.findOne({ workspaceId: m.workspaceId, userId: m.hostUserId, provider: 'google', status: 'connected' }).lean() : null;
  const deleting = op === 'delete' || m.status === 'cancelled';
  if (deleting && !m.calendar?.eventId) {
    if (m.calendar?.syncStatus === 'pending' || m.calendar?.syncStatus === 'failed' || m.calendar?.syncStatus === 'disconnected') {
      await set({ syncStatus: 'not_applicable', lastError: null, conflict: false });
    }
    return;
  }
  if (deleting && (!conn || (m.calendar.accountEmail && m.calendar.accountEmail !== conn.providerAccountEmail))) {
    const message = 'Reconnect the Google account for this meeting to finish cancelling it in Google Calendar.';
    await set({ syncStatus: 'failed', lastError: message, conflict: false });
    await queueCalendarSync(m, 'delete', message);
    return 'deferred';
  }
  if (!conn) {
    if (m.calendar?.eventId) {
      await set({ syncStatus: 'failed', lastError: 'Reconnect the Google account for this meeting to finish syncing.' });
      return 'deferred';
    }
    await set({ syncStatus: wantsMeet ? 'disconnected' : 'not_applicable',
      lastError: wantsMeet ? "Google Calendar isn't connected for this host." : null,
      ...(wantsMeet ? { 'location.joinUrl': null } : {}) });
    return;
  }
  const imported=m.origin==='google';
  const calId = imported ? m.calendar.calendarId : conn.selectedCalendarId || 'primary';
  try {
    if(m.calendar?.accountEmail && m.calendar.accountEmail!==conn.providerAccountEmail)throw Object.assign(new Error('Reconnect the Google account that owns this meeting.'),{auth:true});
    if(imported && m.calendar.readOnly)throw Object.assign(new Error('This Google event is view only. Edit it in Google Calendar.'),{auth:true});
    const headers:any=m.calendar?.etag ? {'If-Match':m.calendar.etag} : {};
    let current: any;
    if (!imported && m.calendar?.eventId && ((m.internalParticipantUserIds || []).length ||
        (m.memberCalendarSyncs || []).some((r: any) => r.syncMode === 'invitation'))) {
      try {
        current = await api(conn, `/calendars/${encodeURIComponent(m.calendar.calendarId || calId)}/events/${encodeURIComponent(m.calendar.eventId)}`);
        if (m.calendar.googleWriteHash === googleWriteHash(current) && current.etag) headers['If-Match'] = current.etag;
      } catch (e: any) { if (!deleting || (e.status !== 404 && e.status !== 410)) throw e; }
    }
    if (deleting) {
      if (m.calendar?.eventId) {
        try { await api(conn, `/calendars/${encodeURIComponent(m.calendar.calendarId || calId)}/events/${encodeURIComponent(m.calendar.eventId)}?sendUpdates=none`, { method: 'DELETE',headers }); }
        catch (e: any) { if (e.status !== 404 && e.status !== 410) throw e; }
      }
      await set({ syncStatus: 'synced', lastSyncedAt: new Date(), lastError: null, conflict: false, remoteDeleted: true });
      return;
    }
    const body: any = {
      summary: m.title, description: m.description || '',
      start: m.calendar?.allDay ? {date:dateKeyOf(m.startAt,m.timezone)} : { dateTime: m.startAt.toISOString(), timeZone: m.timezone },
      end: m.calendar?.allDay ? {date:dateKeyOf(m.endAt,m.timezone)} : { dateTime: m.endAt.toISOString(), timeZone: m.timezone },
      ...(!imported ? { attendees: await meetingAttendees(m, conn.providerAccountEmail), extendedProperties: { private: { cubigentMeetingId: String(m._id) } } } : {}),
      ...(!imported ? { guestsCanSeeOtherGuests: false, guestsCanInviteOthers: false, guestsCanModify: false } : {}),
      location: m.location?.type === 'in_person' ? m.location.physicalAddress : m.location?.type === 'custom_link' ? m.location.customUrl : m.location?.type === 'phone' ? m.location.phoneNumber : '',
    };
    const canonical=(value:string)=>value==='primary'?conn.providerAccountEmail || value:value;
    const moved=!imported && m.calendar?.eventId && canonical(m.calendar.calendarId || calId)!==canonical(calId);
    // A PATCH replaces the attendee array. Preserve existing RSVPs on edits.
    if (!imported && current && !moved) {
      body.attendees = body.attendees.map((a: any) => {
        const previous = (current.attendees || []).find((p: any) => emailOf(p.email) === a.email);
        return previous?.responseStatus ? { ...a, responseStatus: previous.responseStatus } : a;
      });
    }
    if (wantsMeet && (!m.location?.joinUrl || moved)) body.conferenceData = { createRequest: { requestId: `mtg-${m._id}-${crypto.createHash('sha256').update(calId).digest('hex').slice(0,8)}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } };
    if(!wantsMeet && m.calendar?.eventId)body.conferenceData=null;
    const base = `/calendars/${encodeURIComponent(calId)}/events`;
    // CRM delivers the meeting email for both internal and external recipients.
    const qs = '?conferenceDataVersion=1&sendUpdates=none';
    let ev:any;
    if(m.calendar?.eventId && !moved)ev=await api(conn,`${base}/${encodeURIComponent(m.calendar.eventId)}${qs}`,{method:'PATCH',headers,body:JSON.stringify(body)});
    else {
      // A deterministic Google ID makes retry after an unknown POST outcome safe.
      body.id='cbg'+crypto.createHash('sha256').update(`${m.workspaceId}:${m._id}:${calId}`).digest('hex').slice(0,40);
      try {ev=await api(conn,`${base}${qs}`,{method:'POST',body:JSON.stringify(body)});}
      catch(e:any){if(e.status!==409)throw e;ev=await api(conn,`${base}/${body.id}`);if(ev.extendedProperties?.private?.cubigentMeetingId!==String(m._id))throw e;delete body.id;ev=await api(conn,`${base}/${ev.id}${qs}`,{method:'PATCH',headers:ev.etag?{'If-Match':ev.etag}:{},body:JSON.stringify(body)});}
    }
    const previousId=moved?m.calendar.eventId:m.calendar?.previousEventId,previousCal=moved?m.calendar.calendarId:m.calendar?.previousCalendarId;
    await Meeting.updateOne({ _id: m._id }, { $set: {
      'calendar.connectionId': conn._id, 'calendar.calendarId': calId, 'calendar.eventId': ev.id,'calendar.etag':ev.etag,'calendar.iCalUID':ev.iCalUID,'calendar.accountEmail':conn.providerAccountEmail,
      'calendar.googleWriteHash': googleWriteHash(ev),
      ...(!imported ? { 'calendar.invitedEmails': body.attendees.map((a: any) => a.email) } : {}),
      'calendar.syncStatus': 'synced', 'calendar.lastSyncedAt': new Date(), 'calendar.lastError': null,
      'calendar.conflict': false, 'calendar.remoteDeleted': false,
      ...(previousId?{'calendar.previousEventId':previousId,'calendar.previousCalendarId':previousCal}:{}),
      ...(wantsMeet ? {
        'location.joinUrl': ev.hangoutLink || ev.conferenceData?.entryPoints?.find((entry: any) => entry.entryPointType === 'video')?.uri ||
          (moved ? null : m.location?.joinUrl) || null,
        'location.provider': 'google',
      } : { 'location.joinUrl': null }),
    } });
    if(previousId && previousCal) {
      try {await api(conn,`/calendars/${encodeURIComponent(previousCal)}/events/${encodeURIComponent(previousId)}?sendUpdates=none`,{method:'DELETE'});}
      catch(e:any){if(e.status!==404 && e.status!==410)throw e;}
      await Meeting.updateOne({_id:m._id},{$unset:{'calendar.previousEventId':1,'calendar.previousCalendarId':1}});
    }
    await CalendarConnection.updateOne({ _id: conn._id }, { $set: { lastSyncAt: new Date(), lastError: null } });
  } catch (e: any) {
    const msg = e.status===412?'This event also changed in Google. Review the changes and use the Google version, or resolve it before retrying.':safeErr(e);
    await Meeting.updateOne({ _id: m._id }, { $set: { 'calendar.syncStatus': 'failed', 'calendar.lastError': msg,'calendar.conflict':e.status===412, ...(wantsMeet && !m.location?.joinUrl ? { 'location.joinUrl': null } : {}) } });
    await queueCalendarSync(m, deleting ? 'delete' : 'upsert', msg);
    await MeetingActivity.create({ workspaceId: m.workspaceId, meetingId: m._id, action: 'calendar.sync_failed', description: "Google Calendar couldn't be updated", metadata: {} });
    console.error('[meetings/google] sync failed', String(m._id), e?.status || 'provider');
  }
}

/** Write CRM-owned entries using each connected teammate's own calendar access. */
async function syncMemberCalendars(meetingId: any, op: 'upsert' | 'delete', failedOnly = false) {
  const m: any = await Meeting.findById(meetingId).lean();
  if (!m || m.origin === 'google') return;
  const ids = new Set<string>((m.internalParticipantUserIds || []).map(String));
  ids.delete(String(m.hostUserId));
  const rows = new Map<string, any>((m.memberCalendarSyncs || []).map((row: any) => [String(row.ownerUserId), row]));
  const trackedIds = [...new Set([...ids, ...rows.keys()])];
  if (!trackedIds.length) return;
  const [connections, users, members]: any[] = await Promise.all([
    CalendarConnection.find({ workspaceId: m.workspaceId, userId: { $in: trackedIds }, provider: 'google', status: 'connected' }).lean(),
    User.find({ _id: { $in: trackedIds } }).select('_id name').lean(),
    TeamMember.find({ _id: { $in: trackedIds } }).select('_id name').lean(),
  ]);
  const byUser = new Map<string, any>(connections.map((c: any) => [String(c.userId), c]));
  const byEmail = new Map<string, any>(connections.map((c: any) => [emailOf(c.providerAccountEmail), c]));
  const names = new Map<string, string>([...users, ...members].map((p: any) => [String(p._id), String(p.name || '')]));
  const deleting = op === 'delete' || m.status === 'cancelled';
  const hostEmail = emailOf(m.calendar?.accountEmail);
  const hostSynced = m.calendar?.syncStatus === 'synced';
  const groups = new Map<string, string[]>();
  const save = async (userIds: string[], fields: any) => {
    for (const id of userIds) {
      rows.set(id, { ...rows.get(id), ownerUserId: id, ownerName: names.get(id) || rows.get(id)?.ownerName || '', ...fields });
    }
    await Meeting.updateOne({ _id: m._id }, { $set: { memberCalendarSyncs: [...rows.values()] } });
  };
  const isCopy = (row: any) => row?.eventId && row.syncMode !== 'invitation' && row.syncStatus !== 'removed';
  const copyPath = (row: any) => `/calendars/${encodeURIComponent(row.calendarId || 'primary')}/events/${encodeURIComponent(row.eventId)}`;
  const sameCopy = (a: any, b: any) => a.eventId === b.eventId &&
    emailOf(a.accountEmail) === emailOf(b.accountEmail) && (a.calendarId || 'primary') === (b.calendarId || 'primary');
  const findCopy = async (conn: any, row: any) => {
    let event: any;
    try { event = await api(conn, copyPath(row)); }
    catch (e: any) { if (e.status === 404 || e.status === 410) return null; throw e; }
    if (event.status === 'cancelled') return null;
    const properties = event.extendedProperties?.private;
    const trackedOwner = [...rows.values()].some(r => sameCopy(r, row) && String(r.ownerUserId) === properties?.cubigentCalendarOwner);
    if (properties?.cubigentMeetingId !== String(m._id) || (properties.cubigentMemberCopy !== row.eventId && !trackedOwner)) {
      throw Object.assign(new Error('The existing calendar entry could not be verified as a CRM meeting copy.'), { auth: true });
    }
    return event;
  };
  const removeCopy = async (row: any, conn: any) => {
    const event = await findCopy(conn, row);
    if (!event) return;
    try {
      await api(conn, `${copyPath(row)}?sendUpdates=none`, {
        method: 'DELETE', headers: event.etag ? { 'If-Match': event.etag } : {},
      });
    } catch (e: any) { if (e.status !== 404 && e.status !== 410) throw e; }
  };
  // Google Meet meetings list connected members as guests of the host event (see meetingAttendees).
  const memberIsGuest = memberGuestsEnabled() && m.location?.type === 'google_meet';
  /** Visible events on a guest's own calendar that share the host event's iCalUID (the invitation and/or CRM's own copy). */
  const listEntries = async (conn: any, iCalUID: string) => {
    const found: any = await api(conn, `/calendars/primary/events?${new URLSearchParams({ iCalUID, maxResults: '10' })}`);
    return (found.items || []).filter((e: any) => e.status !== 'cancelled');
  };
  /** CRM's own private copy: tagged with this meeting and not organized by the host (an event the host organizes is the invitation). */
  const isCrmEntry = (e: any) => {
    const tag = e.extendedProperties?.private;
    return tag?.cubigentMeetingId === String(m._id) && !!tag.cubigentCalendarOwner && emailOf(e.organizer?.email) !== hostEmail;
  };
  const removeEntry = async (conn: any, e: any) => {
    try { await api(conn, `/calendars/primary/events/${encodeURIComponent(e.id)}?sendUpdates=none`, { method: 'DELETE', headers: e.etag ? { 'If-Match': e.etag } : {} }); }
    catch (x: any) { if (x.status !== 404 && x.status !== 410) throw x; }
  };
  const synced = () => ({ syncStatus: 'synced', lastSyncedAt: new Date(), lastError: null });
  const failure = (e: any) => ({
    syncStatus: 'failed', lastError: e.status === 401 || e.status === 403
      ? 'Reconnect Google Calendar and allow event editing.' : safeErr(e),
  });

  for (const id of ids) {
    if (deleting) break;
    const account = byUser.get(id);
    const email = emailOf(account?.providerAccountEmail);
    if (!email) {
      await save([id], { syncStatus: 'unavailable', lastError: 'Connect Google Calendar to add this meeting automatically.' });
      continue;
    }
    const old = rows.get(id);
    if (isCopy(old) && emailOf(old.accountEmail) !== email) {
      try {
        const original = byEmail.get(emailOf(old.accountEmail));
        if (!original) throw Object.assign(new Error('Reconnect the original Google account to clean up its previous calendar entry.'), { auth: true });
        const stillUsesCopy = [...ids].some(other => other !== id && byUser.get(other)?.providerAccountEmail &&
          emailOf(byUser.get(other).providerAccountEmail) === emailOf(old.accountEmail) &&
          isCopy(rows.get(other)) && sameCopy(rows.get(other), old));
        if (!stillUsesCopy) await removeCopy(old, original);
        await save([id], { syncStatus: 'removed' });
      } catch (e: any) { await save([id], failure(e)); continue; }
    }
    const group = groups.get(email) || [];
    group.push(id);
    groups.set(email, group);
  }

  for (const old of [...rows.values()]) {
    const id = String(old.ownerUserId);
    if ((!deleting && ids.has(id)) || old.syncStatus === 'removed') continue;
    try {
      if (isCopy(old)) {
        const stillUsed = !deleting && [...ids].some(other => isCopy(rows.get(other)) &&
          sameCopy(rows.get(other), old) && emailOf(byUser.get(other)?.providerAccountEmail) === emailOf(old.accountEmail));
        if (!stillUsed) {
          const conn = byEmail.get(emailOf(old.accountEmail));
          if (!conn) throw Object.assign(new Error('Reconnect the original Google account to remove its meeting entry.'), { auth: true });
          await removeCopy(old, conn);
        }
      } else if (old.syncMode === 'invitation' && m.calendar?.eventId && !hostSynced) {
        throw Object.assign(new Error('Waiting for the host calendar to finish syncing.'), { auth: true });
      }
      await save([id], { ...synced(), syncStatus: deleting && ids.has(id) ? 'synced' : 'removed', eventId: null, etag: null, writeHash: null });
    } catch (e: any) { await save([id], failure(e)); }
  }
  if (deleting) return;

  const location = m.location?.type === 'google_meet' ? m.location.joinUrl :
    m.location?.type === 'in_person' ? m.location.physicalAddress :
    m.location?.type === 'custom_link' ? m.location.customUrl :
    m.location?.type === 'phone' ? m.location.phoneNumber : '';
  const body = {
    summary: m.title, location: location || '',
    description: m.location?.type === 'google_meet' && location
      ? [m.description, `Join Google Meet: ${location}`].filter(Boolean).join('\n\n') : m.description || '',
    start: m.calendar?.allDay ? { date: dateKeyOf(m.startAt, m.timezone) } : { dateTime: m.startAt.toISOString(), timeZone: m.timezone },
    end: m.calendar?.allDay ? { date: dateKeyOf(m.endAt, m.timezone) } : { dateTime: m.endAt.toISOString(), timeZone: m.timezone },
  };
  const writeHash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const base = '/calendars/primary/events';
  const query = '?sendUpdates=none';
  for (const [email, group] of groups) {
    // Use one event per Google account, including when two CRM users share that account.
    const conn = byUser.get(group[0]);
    let copies = group.map(id => rows.get(id)).filter(isCopy);
    copies = copies.filter((row, index) => copies.findIndex(other => sameCopy(row, other)) === index);
    try {
      const onGuestList = (m.calendar?.invitedEmails || []).includes(email);
      if (m.calendar?.eventId && !hostSynced) {
        throw Object.assign(new Error('Waiting for the host calendar to finish updating its guest list.'), { auth: true });
      }
      if (m.calendar?.eventId && onGuestList && !(memberIsGuest && email !== hostEmail)) {
        // Listed on the host event but no longer meant to be (for example the meeting left Google Meet).
        throw Object.assign(new Error('Waiting for the host calendar to finish updating its guest list.'), { auth: true });
      }
      if (email !== hostEmail && memberIsGuest && hostSynced && m.calendar.eventId && m.calendar.iCalUID) {
        // Meet admission follows the host event's guest list. The meeting must also reach the member's calendar
        // whatever their "add invitations" setting is. If Google shows the host event's invitation, that is the
        // entry. Otherwise CRM writes ONE private copy through the member's own connection with Google's documented
        // import method and the SAME iCalUID, so an invitation that appears later merges instead of duplicating.
        if (!onGuestList) throw Object.assign(new Error('Waiting for the host calendar to add this member to its guest list.'), { auth: true });
        const iCalUID = m.calendar.iCalUID;
        const entries = await listEntries(conn, iCalUID);
        const mine = entries.filter(isCrmEntry);
        const invitation = entries.find((e: any) => !isCrmEntry(e));
        const link = { calendarId: 'primary', iCalUID };
        if (invitation) {
          for (const e of mine) await removeEntry(conn, e);
          for (const copy of copies) if (!mine.some((e: any) => e.id === copy.eventId)) await removeCopy(copy, conn);
          for (const id of group) {
            await save([id], { ...synced(), connectionId: byUser.get(id)._id, accountEmail: email, syncMode: 'invitation',
              ...link, eventId: invitation.id, etag: invitation.etag || null, writeHash: null });
          }
          continue;
        }
        let entry = mine[0] || null;
        const stale = (r: any) => r.summary !== body.summary || (r.description || '') !== body.description || (r.location || '') !== body.location ||
          (body.start.date ? r.start?.date !== body.start.date || r.end?.date !== body.end.date :
            Date.parse(r.start?.dateTime) !== +m.startAt || Date.parse(r.end?.dateTime) !== +m.endAt ||
            r.start?.timeZone !== m.timezone || r.end?.timeZone !== m.timezone);
        if (!entry || stale(entry)) {
          entry = await api(conn, `${base}/import${query}`, { method: 'POST', body: JSON.stringify({ ...body, iCalUID,
            extendedProperties: { private: { cubigentMeetingId: String(m._id), cubigentCalendarOwner: group[0] } } }) });
        }
        if (!entry?.id) throw new Error('Google Calendar did not return the meeting entry ID.');
        for (const e of mine) if (e.id !== entry.id) await removeEntry(conn, e);
        for (const copy of copies) if (copy.eventId !== entry.id) await removeCopy(copy, conn);
        for (const id of group) {
          await save([id], { ...synced(), connectionId: byUser.get(id)._id, accountEmail: email, syncMode: 'copy',
            ...link, eventId: entry.id, etag: entry.etag || null, writeHash });
        }
        continue;
      }
      if (email === hostEmail && hostSynced && m.calendar.eventId) {
        for (const copy of copies) await removeCopy(copy, conn);
        for (const id of group) {
          await save([id], { ...synced(), connectionId: byUser.get(id)._id, accountEmail: email, syncMode: 'invitation',
            calendarId: m.calendar.calendarId, eventId: m.calendar.eventId, etag: m.calendar.etag, writeHash: null });
        }
        continue;
      }

      let copy = copies.find(row => (row.calendarId || 'primary') === 'primary');
      if (failedOnly && copies.length === 1 && copy && group.every(id => {
        const row = rows.get(id);
        return row?.syncStatus === 'synced' && row.writeHash === writeHash && sameCopy(row, copy);
      })) continue;

      let remote = copy ? await findCopy(conn, copy) : null;
      for (const extra of copies) {
        if (extra !== copy) await removeCopy(extra, conn);
      }
      if (!remote) {
        // Keep an uncertain insert on the same ID even when the provider response was lost.
        const eventId = copy?.eventId && !copy.lastSyncedAt ? copy.eventId :
          'cbm' + crypto.createHash('sha256').update(JSON.stringify([
            String(m.workspaceId), String(m._id), email, m.version || 0, copy?.eventId || '',
          ])).digest('hex').slice(0, 40);
        copy = { syncMode: 'copy', accountEmail: email, calendarId: 'primary', eventId };
        await save(group, { ...copy, syncStatus: 'pending', lastSyncedAt: null, etag: null, writeHash: null });
        const fields = { ...body, id: eventId, extendedProperties: { private: {
          cubigentMeetingId: String(m._id), cubigentMemberCopy: eventId,
        } } };
        try { remote = await api(conn, `${base}${query}`, { method: 'POST', body: JSON.stringify(fields) }); }
        catch (e: any) { if (e.status !== 409) throw e; remote = await findCopy(conn, copy); if (!remote) throw e; }
      }
      if (!remote?.id) throw new Error('Google Calendar did not return the meeting entry ID.');
      // A recovered insert can contain older data if CRM was edited after a timeout.
      if (remote.summary !== body.summary || (remote.description || '') !== body.description ||
          (remote.location || '') !== body.location ||
          (body.start.date ? remote.start?.date !== body.start.date || remote.end?.date !== body.end.date :
            Date.parse(remote.start?.dateTime) !== +m.startAt || Date.parse(remote.end?.dateTime) !== +m.endAt ||
            remote.start?.timeZone !== m.timezone || remote.end?.timeZone !== m.timezone)) {
        remote = await api(conn, `${copyPath(copy)}${query}`, {
          method: 'PATCH', headers: remote.etag ? { 'If-Match': remote.etag } : {}, body: JSON.stringify(body),
        });
      }
      for (const id of group) {
        await save([id], { ...synced(), connectionId: byUser.get(id)._id, accountEmail: email, syncMode: 'copy',
          calendarId: 'primary', eventId: remote.id, etag: remote.etag, writeHash });
      }
    } catch (e: any) { await save(group, failure(e)); }
  }
}

/** Sync host first, then every selected internal calendar; one failure never blocks the others. */
export async function syncMeeting(meetingId:any,op:'upsert'|'delete'='upsert',failedOnly=false):Promise<void | 'deferred'> {
  const before:any=await Meeting.findById(meetingId).lean();
  // Refresh stale internal guest lists before migrating legacy invitations to direct entries.
  let rosterChanged = false;
  if (failedOnly && before?.calendar?.syncStatus === 'synced' && before.origin !== 'google' && op === 'upsert' && before.status !== 'cancelled') {
    const attendees = await meetingAttendees(before, before.calendar?.accountEmail || '');
    rosterChanged = JSON.stringify(attendees.map(a => a.email).sort()) !==
      JSON.stringify([...(before.calendar?.invitedEmails || [])].sort());
  }
  const deleting = op === 'delete' || before?.status === 'cancelled';
  const hostAlreadySynced = failedOnly && before?.calendar?.syncStatus === 'synced' && !rosterChanged &&
    (!deleting || !before.calendar.eventId || before.calendar.remoteDeleted);
  const result=hostAlreadySynced ? undefined : await syncHostMeeting(meetingId,op);
  await syncMeetingMemberEntries(meetingId, op, failedOnly);
  return result;
}

export async function syncMeetingMemberEntries(meetingId: any, op: 'upsert' | 'delete', failedOnly = false) {
  await syncMemberCalendars(meetingId, op, failedOnly);
  const after:any=await Meeting.findById(meetingId).select('workspaceId calendar memberCalendarSyncs').lean();
  const needsRetry=after?.calendar?.syncStatus==='failed'||(after?.memberCalendarSyncs||[]).some((r:any)=>r.syncStatus==='failed');
  if (needsRetry) await queueCalendarSync(after, op, 'One or more meeting calendars need retry.');
  else if (after) await CalendarSyncJob.updateMany({ meetingId: after._id, done: false }, { $set: { done: true } });
}

/** Background retry with increasing delays. Failed entries remain manually retryable. */
export async function retrySyncJobs(limit = 25) {
  const jobs: any[] = await CalendarSyncJob.find({ done: false, nextAttemptAt: { $lte: new Date() }, attempts: { $lt: 5 } }).sort({ nextAttemptAt: 1 }).limit(limit).lean();
  for (const j of jobs) {
    const release = await acquireMeetingWriteLock(String(j.workspaceId));
    try {
      const current = await CalendarSyncJob.findOne({ _id: j._id, done: false, nextAttemptAt: { $lte: new Date() }, attempts: { $lt: 5 } }).lean();
      if (!current) continue;
      const result = await syncMeeting(current.meetingId, current.op, true);
      const minutes = result === 'deferred' ? 5 : [5, 15, 60, 180, 360][Math.min(current.attempts, 4)];
      await CalendarSyncJob.updateOne({ _id: j._id, done: false }, {
        $set: { nextAttemptAt: new Date(Date.now() + minutes * 60000) },
        ...(result === 'deferred' ? {} : { $inc: { attempts: 1 } }),
      });
    } finally {
      await release();
    }
  }
  return jobs.length;
}

/** Sync every upcoming CRM meeting this user is part of that is not fully synced yet.
 *  Runs when a user connects Google (meetings made while they were disconnected, and meetings they were
 *  added to, were skipped) and from "Sync now". People who were NOT connected before also get the CRM
 *  meeting email on their Google address. The caller must already hold the workspace write lock. */
export async function resyncUpcomingMeetings(wid: any, userId: any, limit = 200, skipIds: string[] = []) {
  const uid = String(userId);
  const connection = await CalendarConnection.findOne({ workspaceId: wid, userId, provider: 'google', status: 'connected' }).lean();
  const accountEmail = emailOf(connection?.providerAccountEmail);
  const rows: any[] = await Meeting.find({
    workspaceId: wid, origin: { $ne: 'google' }, status: { $in: ['scheduled', 'confirmed'] }, endAt: { $gt: new Date() },
    ...(skipIds.length ? { _id: { $nin: skipIds } } : {}),
    $or: [{ hostUserId: userId }, { internalParticipantUserIds: userId }],
  }).select('hostUserId internalParticipantUserIds calendar memberCalendarSyncs location').sort({ startAt: 1 }).limit(limit).lean();
  let done = 0;
  for (const m of rows) {
    const isHost = String(m.hostUserId) === uid;
    const memberRows: any[] = m.memberCalendarSyncs || [];
    const myRow = memberRows.find(x => String(x.ownerUserId) === uid);
    // Meet meetings with a synced host event list connected members as guests; older direct copies must migrate.
    const meetGuests = memberGuestsEnabled() && m.location?.type === 'google_meet' && !!m.calendar?.eventId;
    const invited = new Set<string>((m.calendar?.invitedEmails || []).map(emailOf));
    const memberOk = (id: string) => {
      const row = memberRows.find(x => String(x.ownerUserId) === id);
      return row?.syncStatus === 'synced' && (id !== uid || emailOf(row.accountEmail) === accountEmail) && (row.syncMode === 'copy' && !!row.writeHash && (!meetGuests || (row.iCalUID || null) === (m.calendar?.iCalUID || null)) ||
        row.syncMode === 'invitation' && (invited.has(emailOf(row.accountEmail)) ||
          row.eventId === m.calendar?.eventId && emailOf(row.accountEmail) === emailOf(m.calendar?.accountEmail)));
    };
    const others: string[] = (m.internalParticipantUserIds || []).map(String).filter((id: string) => id !== String(m.hostUserId));
    const needs = isHost ? (m.calendar?.syncStatus !== 'synced' || others.some(id => !memberOk(id))) : !memberOk(uid);
    if (!needs) continue;
    const wasDisconnected = isHost ? ['not_applicable', 'disconnected'].includes(m.calendar?.syncStatus) : (!myRow || myRow.syncStatus === 'unavailable');
    try {
      await syncMeeting(m._id, 'upsert', true);
      if (wasDisconnected) await notifyMemberConnected(m._id, userId);
      done++;
    } catch (e: any) { console.error('[meetings/google] resync failed', String(m._id), e?.status || 'provider'); }
  }
  return done;
}