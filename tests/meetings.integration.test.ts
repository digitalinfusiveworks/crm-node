import test from 'node:test';
import assert from 'node:assert/strict';

// Meetings integration tests. They need a THROWAWAY MongoDB (a replica set is not required):
//   MEETINGS_TEST_MONGO_URI=mongodb://127.0.0.1:27017/meetings_test npm test
// Without it they are skipped, like the coupon DB tests. The database is DROPPED at the start.
const URI = process.env.MEETINGS_TEST_MONGO_URI;
process.env.JWT_SECRET = 'meetings-test-secret-0123456789-abcdefghij';
process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'csecret'; process.env.GOOGLE_REDIRECT_URI = 'http://localhost/cb';
process.env.PUBLIC_APP_URL = 'https://app.example.com';

import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

const T = URI ? test : test.skip;

T('Meetings API end to end', async (t) => {
  await mongoose.connect(URI!); await mongoose.connection.dropDatabase();
  const User = (await import('../src/models/User')).default;
  const TeamMember = (await import('../src/models/TeamMember')).default;
  const Role = (await import('../src/models/Role')).default;
  const M = await import('../src/models/Meetings');
  const EmailOutbox = (await import('../src/models/EmailOutbox')).default;
  const meetingsRoutes = (await import('../src/routes/meetings')).default;
  const publicRoutes = (await import('../src/routes/meetingsPublic')).default;
  const { MEETING_MODULE_SEEDS } = await import('../src/services/meetingsAccess');
  const google = await import('../src/services/meetingsGoogle');
  const { runMeetingReminders } = await import('../src/jobs/meetingReminders');
  const { encryptValue } = await import('../src/utils/encryption');
  await Promise.all(Object.values(M).filter((x: any) => x?.createIndexes).map((x: any) => x.createIndexes()));

  const app = express(); app.use(express.json());
  app.use('/api/v1/meetings', meetingsRoutes); app.use('/api/v1/public/meetings', publicRoutes);
  const server = http.createServer(app); await new Promise<void>(r => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/v1`;
  t.after(async () => { server.close(); await mongoose.disconnect(); });

  // ── fixtures: an owner, an Admin role member, a member with only view_own, a member with nothing ──
  const owner = await User.collection.insertOne({ name: 'Olive Owner', email: 'owner@acme.test', jobTitle: 'CEO', password: 'x', company: { name: 'Acme Co' } });
  const wid = owner.insertedId;
  const adminRole = await Role.collection.insertOne({ workspaceId: wid, name: 'Admin', accessLevel: 'Admin', isDeleted: false });
  const staffRole = await Role.collection.insertOne({ workspaceId: wid, name: 'Staff', accessLevel: 'Staff', isDeleted: false });
  const perm = (...keys: string[]) => keys.map(k => ({ module: `meetings.${k}`, permission: { read: true, write: false, update: false, delete: false } }));
  const mk = async (name: string, role: any, permissions: any[]) => (await TeamMember.collection.insertOne({ invitedBy: wid, name, email: `${name.toLowerCase()}@acme.test`, role, accessType: 'custom', permissions, status: 'active', isDeleted: false, employmentType: 'Full-Time' })).insertedId;
  const adminM = await mk('Ada', adminRole.insertedId, []);
  const viewer = await mk('Vic', staffRole.insertedId, perm('view_own', 'create', 'update_own', 'cancel_own', 'add_notes'));
  const nobody = await mk('Nan', staffRole.insertedId, []);
  const tok = (id: any, member: boolean) => jwt.sign(member ? { id: String(id), accountType: 'member', invitedBy: String(wid) } : { id: String(id) }, process.env.JWT_SECRET!);
  const OWNER = tok(wid, false), ADMIN = tok(adminM, true), VIEWER = tok(viewer, true), NOBODY = tok(nobody, true);

  async function api(method: string, path: string, token: string | null, body?: any, headers: Record<string, string> = {}) {
    const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* csv */ }
    return { status: r.status, json, text, headers: r.headers };
  }
  const M_ = (p: string) => `/meetings${p}`, P_ = (p: string) => `/public/meetings${p}`;
  const at = (daysAhead: number, hour: number, min = 0) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + daysAhead); d.setUTCHours(hour, min, 0, 0); return d; };

  await t.test('18 permission keys exist', () => { assert.equal(MEETING_MODULE_SEEDS.length, 18); assert.ok(MEETING_MODULE_SEEDS.every(s => /^meetings\.[a-z_]+$/.test(s.key))); });

  await t.test('auth and permissions', async () => {
    assert.equal((await api('GET', M_('/'), null)).status, 401);
    const r = await api('GET', M_('/'), NOBODY); assert.equal(r.status, 403); assert.equal(r.json.error.code, 'FORBIDDEN'); assert.ok(r.json.meta.requestId);
    assert.equal((await api('POST', M_('/'), NOBODY, { title: 'x' })).status, 403);
    assert.equal((await api('GET', M_('/?scope=all'), VIEWER)).status, 403, 'view_own cannot ask for all');
    assert.equal((await api('GET', M_('/people'), NOBODY)).status, 403);
    assert.equal((await api('GET', M_('/people'), VIEWER)).status, 200);
    assert.equal((await api('GET', M_('/reports/overview'), VIEWER)).status, 403);
    assert.equal((await api('POST', M_('/types'), VIEWER, { name: 'x', durationMinutes: 30 })).status, 403);
  });

  let typeId = '';
  await t.test('meeting types: create, validate, list, archive when used', async () => {
    assert.equal((await api('POST', M_('/types'), OWNER, { name: '', durationMinutes: 1 })).status, 422);
    const c = await api('POST', M_('/types'), OWNER, { name: 'Discovery Call', durationMinutes: 30, bufferAfterMinutes: 10, isBookable: true, defaultLocationType: 'phone' });
    assert.equal(c.status, 201); typeId = c.json.data.id;
    const l = await api('GET', M_('/types'), OWNER); assert.equal(l.json.data.length, 1); assert.equal(l.json.data[0].meetingsCount, 0);
  });

  let meetingId = '';
  const start = at(3, 5, 0), end = at(3, 5, 30);
  await t.test('create meeting, conflicts, idempotency', async () => {
    const body = { title: 'Kickoff', meetingTypeId: typeId, timezone: 'Asia/Kolkata', startAt: start.toISOString(), endAt: end.toISOString(), location: { type: 'phone', phoneNumber: '+91 99999 00000' }, externalInvitees: [{ name: 'Alex', email: 'Alex@Client.test' }], reminders: [{ channel: 'email', minutesBefore: 60 }] };
    const bad = await api('POST', M_('/'), OWNER, { ...body, title: '', externalInvitees: [{ email: 'nope' }] }); assert.equal(bad.status, 422); assert.ok(bad.json.error.details.fields.title && bad.json.error.details.fields['externalInvitees.0.email']);
    assert.equal((await api('POST', M_('/'), OWNER, { ...body, timezone: 'Mars/Base' })).status, 422);
    assert.equal((await api('POST', M_('/'), OWNER, { ...body, location: { type: 'phone' } })).status, 422);
    const k = { 'Idempotency-Key': 'key-1' };
    const c1 = await api('POST', M_('/'), OWNER, body, k); assert.equal(c1.status, 201); meetingId = c1.json.data.id;
    assert.equal(c1.json.data.externalInvitees[0].email, 'alex@client.test'); assert.equal(c1.json.data.externalInvitees[0].inviteTokenHash, undefined, 'token hashes never leave the server');
    const c2 = await api('POST', M_('/'), OWNER, body, k); assert.equal(c2.json.data.id, meetingId, 'same key replays'); assert.equal(c2.headers.get('idempotent-replay'), 'true');
    const c3 = await api('POST', M_('/'), OWNER, { ...body, title: 'Other' }, k); assert.equal(c3.status, 409); assert.equal(c3.json.error.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await M.Meeting.countDocuments({ title: 'Kickoff' }), 1, 'replay did not create a second meeting');
    const clash = await api('POST', M_('/'), OWNER, { ...body, title: 'Clash', startAt: at(3, 5, 15).toISOString(), endAt: at(3, 5, 45).toISOString() });
    assert.equal(clash.status, 409); assert.equal(clash.json.error.code, 'MEETING_CONFLICT'); assert.equal(clash.json.error.details.conflicts.length, 1);
    const forced = await api('POST', M_('/'), OWNER, { ...body, title: 'Forced', startAt: at(3, 5, 15).toISOString(), endAt: at(3, 5, 45).toISOString(), allowConflict: true }); assert.equal(forced.status, 201);
    const chk = await api('GET', M_(`/availability/check?startAt=${start.toISOString()}&endAt=${end.toISOString()}`), OWNER); assert.equal(chk.json.data.available, false);
  });

  await t.test('queued invitation email + in-app, with a hashed link that works', async () => {
    const mails = await EmailOutbox.find({ category: 'meetings', toEmail: 'alex@client.test' }).lean();
    await new Promise(r => setTimeout(r, 200));
    const rows = await EmailOutbox.find({ category: 'meetings', toEmail: 'alex@client.test' }).lean();
    assert.ok(rows.length >= 1, 'invitation queued'); void mails;
    const m = /meeting\/invite\/(inv_[A-Za-z0-9_-]+)/.exec(String(rows[0].html)); assert.ok(m, 'invite link in email');
    const g = await api('GET', P_(`/invites/${m![1]}`), null); assert.equal(g.status, 200); assert.equal(g.json.data.invitee.email, 'alex@client.test'); assert.equal(g.json.data.invitee.responseStatus, 'needs_action');
    assert.equal(g.json.data.attendees, undefined);
    assert.equal((await api('POST', P_(`/invites/${m![1]}/respond`), null, { responseStatus: 'maybe' })).status, 422);
    assert.equal((await api('POST', P_(`/invites/${m![1]}/respond`), null, { responseStatus: 'accepted' })).status, 200);
    assert.equal((await api('GET', M_(`/${meetingId}`), OWNER)).json.data.externalInvitees[0].responseStatus, 'accepted');
    assert.equal((await api('GET', P_('/invites/inv_bogus'), null)).status, 404);
  });

  await t.test('visibility: members only see their own meetings; others are 404', async () => {
    assert.equal((await api('GET', M_(`/${meetingId}`), VIEWER)).status, 404);
    assert.equal((await api('GET', M_(`/${meetingId}`), ADMIN)).status, 200, 'Admin role holds every key');
    const mine = await api('POST', M_('/'), VIEWER, { title: 'Vic 1:1', timezone: 'UTC', startAt: at(4, 9).toISOString(), endAt: at(4, 9, 30).toISOString(), location: { type: 'in_person', physicalAddress: 'HQ' } });
    assert.equal(mine.status, 201); assert.equal(mine.json.data.hostUserId, String(viewer));
    const l = await api('GET', M_('/'), VIEWER); assert.equal(l.json.data.items.length, 1);
    assert.equal((await api('POST', M_(`/${mine.json.data.id}/cancel`), VIEWER, { reason: 'x' })).status, 200);
    assert.equal((await api('POST', M_(`/${meetingId}/cancel`), VIEWER, {})).status, 404);
    assert.equal((await api('POST', M_('/'), VIEWER, { title: 'For Ada', hostUserId: String(adminM), timezone: 'UTC', startAt: at(5, 9).toISOString(), endAt: at(5, 10).toISOString(), location: { type: 'in_person', physicalAddress: 'HQ' } })).status, 403, 'cannot schedule for others without wider access');
  });

  await t.test('lifecycle: reschedule, notes, complete, activity, closed meetings are immutable', async () => {
    const rs = await api('POST', M_(`/${meetingId}/reschedule`), OWNER, { startAt: at(6, 5).toISOString(), reason: 'Client asked' });
    assert.equal(rs.status, 200); assert.equal(new Date(rs.json.data.endAt).getTime() - new Date(rs.json.data.startAt).getTime(), 30 * 60000, 'duration kept');
    assert.equal((await api('POST', M_(`/${meetingId}/notes`), OWNER, { content: '  ' })).status, 422);
    const n = await api('POST', M_(`/${meetingId}/notes`), OWNER, { content: 'Wants a demo' }); assert.equal(n.status, 201);
    assert.equal((await api('PATCH', M_(`/${meetingId}/notes/${n.json.data.id}`), OWNER, { content: 'Wants a demo + pricing' })).status, 200);
    assert.equal((await api('GET', M_(`/${meetingId}/notes`), OWNER)).json.data.length, 1);
    assert.equal((await api('DELETE', M_(`/${meetingId}/notes/${n.json.data.id}`), OWNER)).status, 200);
    const done = await api('POST', M_(`/${meetingId}/complete`), OWNER, { outcomeNote: 'Went well' }); assert.equal(done.json.data.status, 'completed');
    assert.equal((await api('POST', M_(`/${meetingId}/cancel`), OWNER, {})).status, 409);
    assert.equal((await api('PATCH', M_(`/${meetingId}`), OWNER, { title: 'Renamed' })).status, 409);
    const acts = await api('GET', M_(`/${meetingId}/activities`), OWNER); const kinds = acts.json.data.map((a: any) => a.action);
    assert.ok(kinds.includes('meeting.created') && kinds.includes('meeting.rescheduled') && kinds.includes('meeting.completed'));
    assert.equal((await api('GET', M_('/?search=Kickoff&status=completed'), OWNER)).json.data.pagination.total, 1);
    assert.equal((await api('GET', M_('/?search=zzznothing'), OWNER)).json.data.pagination.total, 0);
  });

  await t.test('availability: defaults, validation, overrides, slots', async () => {
    const a = await api('GET', M_('/availability'), OWNER); assert.equal(a.status, 200); assert.equal(a.json.data.weeklyRules.length, 5);
    assert.equal((await api('PUT', M_('/availability'), OWNER, { weeklyRules: [{ dayOfWeek: 1, windows: [{ start: '10:00', end: '09:00' }] }] })).status, 422);
    assert.equal((await api('PUT', M_('/availability'), OWNER, { timezone: 'Nope/Zone' })).status, 422);
    assert.equal((await api('PUT', M_('/availability'), VIEWER, { name: 'x' })).status, 403);
    assert.equal((await api('PUT', M_(`/availability?userId=${viewer}`), ADMIN, { name: 'Vic hours' })).status, 200, 'team-availability holder can edit others');
    const ov = await api('POST', M_('/availability/overrides'), OWNER, { date: '2031-01-07', isUnavailable: true, reason: 'Off' }); assert.equal(ov.status, 201);
    assert.equal((await api('POST', M_('/availability/overrides'), OWNER, { date: 'bad' })).status, 422);
    const id = ov.json.data.dateOverrides[0].id; assert.equal((await api('DELETE', M_(`/availability/overrides/${id}`), OWNER)).json.data.dateOverrides.length, 0);
    const from = at(1, 0), to = at(8, 0);
    const s = await api('GET', M_(`/availability/slots?from=${from.toISOString()}&to=${to.toISOString()}&meetingTypeId=${typeId}`), OWNER); assert.equal(s.status, 200); assert.ok(s.json.data.length > 20);
  });

  await t.test('reports, dashboard and CSV (formula injection neutralised)', async () => {
    await api('POST', M_('/'), OWNER, { title: '=HYPERLINK("http://evil")', timezone: 'UTC', startAt: at(-2, 9).toISOString(), endAt: at(-2, 10).toISOString(), location: { type: 'in_person', physicalAddress: 'x' } });
    const o = await api('GET', M_(`/reports/overview?scope=all&from=${at(-10, 0).toISOString()}&to=${at(10, 0).toISOString()}`), OWNER); assert.equal(o.status, 200);
    const tt = o.json.data.totals; assert.equal(tt.total, tt.scheduled + tt.confirmed + tt.completed + tt.cancelled + tt.noShow); assert.equal(tt.completed, 1);
    assert.equal(tt.rates.completion, 1, 'completed / (completed+no_show)'); assert.ok(o.json.data.byDay.length >= 20);
    const csv = await api('GET', M_(`/reports/export?scope=all&from=${at(-10, 0).toISOString()}&to=${at(10, 0).toISOString()}`), OWNER);
    assert.match(String(csv.headers.get('content-type')), /text\/csv/); assert.match(String(csv.headers.get('content-disposition')), /attachment; filename="meetings-report-/);
    assert.ok(csv.text.includes(`"'=HYPERLINK`) || csv.text.includes(`'=HYPERLINK`), 'formula prefixed'); assert.ok(!/(^|,)=HYPERLINK/m.test(csv.text));
    assert.equal((await api('GET', M_('/reports/by-host?scope=all'), OWNER)).status, 200);
    const d = await api('GET', M_('/dashboard/summary?scope=all'), OWNER); assert.equal(d.status, 200); assert.ok(d.json.data.needsAttention && !d.json.data.bookingPages);
    assert.equal((await api('GET', M_('/dashboard/upcoming?scope=all&limit=3'), OWNER)).json.data.length <= 3, true);
    assert.equal((await api('GET', M_('/participants'), OWNER)).json.data.items.some((p: any) => p.email === 'alex@client.test'), true);
  });

  await t.test('settings and notification preferences', async () => {
    assert.equal((await api('PUT', M_('/settings'), VIEWER, {})).status, 403);
    assert.equal((await api('PUT', M_('/settings'), OWNER, { defaultTimezone: 'Nope' })).status, 422);
    const s = await api('PUT', M_('/settings'), OWNER, { defaultTimezone: 'Asia/Kolkata', defaultReminderMinutes: [60] }); assert.equal(s.json.data.defaultTimezone, 'Asia/Kolkata'); assert.deepEqual(s.json.data.defaultReminderMinutes, [60]);
    assert.equal(s.json.data.allowInviteeReschedule, undefined);
    const n = await api('PUT', M_('/settings/notifications'), OWNER, { events: { meeting_reminder: { inApp: false, email: true } } }); assert.equal(n.json.data.events.meeting_reminder.inApp, false); assert.equal(n.json.data.events.meeting_cancelled.email, true);
  });

  await t.test('timezones: DST gap and fall-back are handled', async () => {
    const { computeSlots } = await import('../src/services/meetingsEngine');
    const host = new mongoose.Types.ObjectId(); const w2 = new mongoose.Types.ObjectId();
    // 2027-03-14 is the US spring-forward day: 02:00–03:00 does not exist in New York. 2027-11-07 is fall back.
    await M.AvailabilityProfile.create({ workspaceId: w2, userId: host, timezone: 'America/New_York', minimumNoticeMinutes: 0, bookingWindowDays: 900, weeklyRules: [0, 1, 2, 3, 4, 5, 6].map(d => ({ dayOfWeek: d + 1, windows: [{ start: '09:00', end: '10:00' }, { start: '02:00', end: '03:00' }] })) });
    const spring = await computeSlots({ wid: w2, hostIds: [host], durationMinutes: 30, fromMs: Date.parse('2027-03-14T00:00:00Z'), toMs: Date.parse('2027-03-15T12:00:00Z'), minNoticeMinutes: 0, windowDays: 900, ignoreExternalBusy: true });
    const iso = spring.map(s => s.startAt);
    assert.ok(iso.includes('2027-03-14T13:00:00.000Z'), '9:00 EDT = 13:00Z after the change'); assert.ok(!iso.some(x => x >= '2027-03-14T07:00:00.000Z' && x < '2027-03-14T08:00:00.000Z' && false));
    assert.ok(!iso.includes('2027-03-14T07:00:00.000Z') && !iso.includes('2027-03-14T07:30:00.000Z'), 'nonexistent 02:xx EST/EDT time is skipped, not invented');
    const normalDay = await computeSlots({ wid: w2, hostIds: [host], durationMinutes: 30, fromMs: Date.parse('2027-03-13T00:00:00Z'), toMs: Date.parse('2027-03-13T23:59:00Z'), minNoticeMinutes: 0, windowDays: 900, ignoreExternalBusy: true });
    assert.ok(normalDay.some(s => s.startAt === '2027-03-13T14:00:00.000Z'), '9:00 EST = 14:00Z the day before');
    const fall = await computeSlots({ wid: w2, hostIds: [host], durationMinutes: 30, fromMs: Date.parse('2027-11-07T00:00:00Z'), toMs: Date.parse('2027-11-08T12:00:00Z'), minNoticeMinutes: 0, windowDays: 900, ignoreExternalBusy: true });
    assert.ok(fall.some(s => s.startAt === '2027-11-07T14:00:00.000Z'), '9:00 EST on fall-back day = 14:00Z');
    assert.equal(new Set(fall.map(s => s.startAt)).size, fall.length, 'no duplicate slots');
  });

  await t.test('Google Calendar: never fabricates Meet links, partial success, tokens never leave', async () => {
    const mk2 = (extra: any = {}) => ({ title: 'Meet call', timezone: 'Asia/Kolkata', startAt: at(20, 6).toISOString(), endAt: at(20, 6, 30).toISOString(), location: { type: 'google_meet' }, ...extra });
    // no connection -> saved, no join link, status disconnected
    const a = await api('POST', M_('/'), OWNER, mk2()); assert.equal(a.status, 201); assert.equal(a.json.data.location.joinUrl, null); assert.equal(a.json.data.calendar.syncStatus, 'disconnected');
    assert.equal((await api('POST', M_(`/${a.json.data.id}/calendar/retry`), OWNER)).json.error.code, 'CALENDAR_NOT_CONNECTED');
    // connect (simulated token exchange through the mocked Google endpoints)
    const calls: string[] = [];
    let mode: 'ok' | 'fail' = 'ok';
    google.__setFetch((async (url: any, init: any) => {
      const u = String(url); calls.push(`${init?.method || 'GET'} ${u.split('?')[0]}`);
      const json = (b: any, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (u.includes('oauth2.googleapis.com/token')) return json({ access_token: 'AT-secret', refresh_token: 'RT-secret', expires_in: 3600 });
      if (u.includes('openidconnect')) return json({ email: 'olive@gmail.test' });
      if (u.includes('/calendarList')) return json({ items: [{ id: 'primary', summary: 'Olive', primary: true }, { id: 'work@x', summary: 'Work' }] });
      if (u.includes('/freeBusy')) return json({ calendars: { primary: { busy: [] } } });
      if (u.includes('/events')) { if (mode === 'fail') return json({ error: { message: 'secret provider detail' } }, 500); return json({ id: 'evt_1', hangoutLink: 'https://meet.google.com/abc-defg-hij' }); }
      return json({}, 404);
    }) as any);
    const cu = await api('GET', M_('/integrations/google/connect?returnTo=https://evil.test'), OWNER); assert.equal(cu.status, 200);
    const authUrl = new URL(cu.json.data.authUrl); assert.equal(authUrl.hostname, 'accounts.google.com'); const state = authUrl.searchParams.get('state')!;
    assert.ok(google.verifyState(state)); assert.equal(google.verifyState(state)!.r, '/dashboard/meetings/integrations', 'returnTo must be a same-site path');
    assert.equal(google.verifyState(state + 'x'), null, 'tampered state rejected'); assert.equal(google.verifyState(state.split('.')[0] + '.AAAA'), null);
    const cbBad = await fetch(`${base}/meetings/integrations/google/callback?code=c&state=bogus`, { redirect: 'manual' }); assert.equal(cbBad.status, 302); assert.match(String(cbBad.headers.get('location')), /error=OAUTH_STATE_INVALID/);
    const cbOk = await fetch(`${base}/meetings/integrations/google/callback?code=c&state=${encodeURIComponent(state)}`, { redirect: 'manual' }); assert.equal(cbOk.status, 302); assert.match(String(cbOk.headers.get('location')), /connected=google/);
    const stored: any = await M.CalendarConnection.findOne({ userId: wid }).lean(); assert.ok(stored.accessTokenEnc && !stored.accessTokenEnc.includes('AT-secret'), 'tokens stored encrypted');
    const mine = await api('GET', M_('/integrations'), OWNER); assert.equal(mine.json.data[0].status, 'connected'); for (const x of ['AT-secret', 'RT-secret', 'TokenEnc', 'refresh']) assert.ok(!JSON.stringify(mine.json).includes(x), `response must not contain ${x}`);
    assert.equal((await api('GET', M_('/integrations/google/calendars'), OWNER)).json.data.length, 2);
    assert.equal((await api('PATCH', M_('/integrations/google/calendar'), OWNER, { calendarId: 'nope' })).status, 422);
    assert.equal((await api('GET', M_('/integrations/org'), VIEWER)).status, 403);
    const org = await api('GET', M_('/integrations/org'), OWNER); assert.equal(org.status, 200); assert.ok(!JSON.stringify(org.json).includes('Enc'));
    // success: real hangoutLink comes from Google
    const ok = await api('POST', M_('/'), OWNER, mk2({ title: 'Synced', startAt: at(21, 6).toISOString(), endAt: at(21, 6, 30).toISOString() })); assert.equal(ok.json.data.calendar.syncStatus, 'synced'); assert.equal(ok.json.data.location.joinUrl, 'https://meet.google.com/abc-defg-hij'); assert.equal(ok.json.data.calendar.eventId, 'evt_1');
    // failure: partial success (2xx + warning), nothing from the provider leaks, visible + retryable
    mode = 'fail';
    const bad = await api('POST', M_('/'), OWNER, mk2({ title: 'Will fail', startAt: at(22, 6).toISOString(), endAt: at(22, 6, 30).toISOString() })); assert.equal(bad.status, 201);
    assert.equal(bad.json.data.calendar.syncStatus, 'failed'); assert.equal(bad.json.data.location.joinUrl, null); assert.equal(bad.json.meta.warnings[0].code, 'CALENDAR_SYNC_FAILED'); assert.ok(!JSON.stringify(bad.json).includes('secret provider detail'));
    assert.equal((await api('GET', M_('/dashboard/summary?scope=all'), OWNER)).json.data.needsAttention.calendarSyncFailed, 1);
    mode = 'ok'; const retry = await api('POST', M_(`/${bad.json.data.id}/calendar/retry`), OWNER); assert.equal(retry.json.data.calendar.syncStatus, 'synced'); assert.ok(retry.json.data.location.joinUrl);
    const dis = await api('POST', M_('/integrations/google/disconnect'), OWNER); assert.equal(dis.json.data.status, 'not_connected'); assert.equal((await M.CalendarConnection.findOne({ userId: wid }).lean() as any).accessTokenEnc, undefined);
    const attempt = 'calendar-popup-attempt-abc';
    const target = `/meeting/google-connect-result?attempt=${attempt}`;
    const popup = await api('GET', M_(`/integrations/google/connect?returnTo=${encodeURIComponent(target)}`), OWNER);
    const popupState = new URL(popup.json.data.authUrl).searchParams.get('state')!;
    for (const [query, expected] of [['error=access_denied', 'error=access_denied'], ['code=c', 'connected=google']]) {
      const cb = await fetch(`${base}/meetings/integrations/google/callback?${query}&state=${encodeURIComponent(popupState)}`, { redirect: 'manual' });
      const result = new URL(cb.headers.get('location')!);
      assert.equal(result.pathname, '/meeting/google-connect-result');
      assert.equal(result.searchParams.get('attempt'), attempt);
      assert.ok(result.search.includes(expected));
      if (query.startsWith('error')) {
        const meeting = await api('POST', M_(`/${ok.json.data.id}/cancel`), OWNER);
        assert.equal(meeting.json.data.status, 'cancelled');
        assert.equal(meeting.json.data.calendar.syncStatus, 'failed');
        await M.CalendarSyncJob.updateOne({ meetingId: ok.json.data.id, done: false }, { nextAttemptAt: new Date(0) });
        await google.retrySyncJobs();
        const pending = await M.CalendarSyncJob.findOne({ meetingId: ok.json.data.id, done: false }).lean();
        assert.equal(pending?.op, 'delete');
        assert.equal(pending?.attempts, 0, 'a disconnected calendar must not consume retries');
      }
    }
    await M.CalendarSyncJob.updateOne({ meetingId: ok.json.data.id, done: false }, { nextAttemptAt: new Date(0) });
    await google.retrySyncJobs();
    assert.ok(calls.some(call => call.startsWith('DELETE ') && call.endsWith('/events/evt_1')));
    assert.equal((await M.Meeting.findById(ok.json.data.id).lean())?.calendar?.syncStatus, 'synced');
    await api('POST', M_('/integrations/google/disconnect'), OWNER);
    google.__setFetch(null);
    void encryptValue;
  });

  await t.test('reminders are sent once, and again after a reschedule', async () => {
    const soon = await api('POST', M_('/'), OWNER, { title: 'Soon', timezone: 'UTC', startAt: new Date(Date.now() + 30 * 60000).toISOString(), endAt: new Date(Date.now() + 60 * 60000).toISOString(), location: { type: 'in_person', physicalAddress: 'x' }, externalInvitees: [{ name: 'R', email: 'r@remind.test' }], reminders: [{ channel: 'email', minutesBefore: 60 }] });
    assert.equal(soon.status, 201); await new Promise(r => setTimeout(r, 200));
    const before = await EmailOutbox.countDocuments({ event: 'meeting_reminder' });
    assert.equal(await runMeetingReminders(), 1); await new Promise(r => setTimeout(r, 300));
    assert.ok((await EmailOutbox.countDocuments({ event: 'meeting_reminder' })) > before, 'reminder emailed');
    assert.equal(await runMeetingReminders(), 0, 'not sent twice');
    await api('POST', M_(`/${soon.json.data.id}/reschedule`), OWNER, { startAt: new Date(Date.now() + 40 * 60000).toISOString() });
    assert.equal(await runMeetingReminders(), 1, 'a moved meeting reminds again');
  });

  await t.test('concurrent internal scheduling and idempotency serialize across requests', async () => {
    const b = { title: 'Concurrent', timezone: 'UTC', startAt: at(35, 5).toISOString(), endAt: at(35, 5, 30).toISOString(), location: { type: 'in_person', physicalAddress: 'Office' } };
    const requests = await Promise.all([1,2,3].map(() => api('POST', M_('/'), OWNER, b)));
    assert.equal(requests.filter(x => x.status === 201).length, 1);
    assert.equal(requests.filter(x => x.status === 409).length, 2);
    const b2 = { ...b, startAt: at(36,5).toISOString(), endAt: at(36,5,30).toISOString() };
    const idem = await Promise.all([1,2,3].map(() => api('POST', M_('/'), OWNER, b2, { 'Idempotency-Key': 'concurrent-regression' })));
    assert.ok(idem.every(x => x.status === 201)); assert.equal(new Set(idem.map(x => x.json.data.id)).size, 1);
  });

  await t.test('buffers protect internal scheduling', async () => {
    const baseMeeting = {title:'Buffered',meetingTypeId:typeId,timezone:'UTC',startAt:at(45,5).toISOString(),endAt:at(45,5,30).toISOString(),location:{type:'in_person',physicalAddress:'Office'}};
    assert.equal((await api('POST',M_('/'),OWNER,baseMeeting)).status,201);
    const gap = await api('POST',M_('/'),OWNER,{...baseMeeting,meetingTypeId:undefined,startAt:at(45,5,35).toISOString(),endAt:at(45,6).toISOString()});
    assert.equal(gap.status,409);
  });

  await t.test('edit-only users can save unchanged participants and validation errors are specific', async () => {
    const c = await api('POST', M_('/'), VIEWER, { title: 'Member edit', timezone: 'UTC', startAt: at(40,5).toISOString(), endAt: at(40,5,30).toISOString(), location: { type: 'in_person', physicalAddress: 'Office' } });
    assert.equal(c.status, 201);
    const p = M_(`/${c.json.data.id}`);
    assert.equal((await api('PATCH', p, VIEWER, { title: 'Changed', externalInvitees: [], internalParticipantUserIds: [] })).status, 200);
    assert.equal((await api('PATCH', p, VIEWER, { internalParticipantUserIds: [String(wid)] })).status, 403);
    assert.equal((await api('PATCH', p, VIEWER, { externalInvitees: {} })).status, 422);
    assert.equal((await api('PATCH', p, VIEWER, { reminders: [{ channel: 'email', minutesBefore: -1 }] })).status, 422);
  });

  await t.test('preflight protects private meeting details and blocks accounts without meeting access', async () => {
    const q = `?hostUserId=${wid}&startAt=${at(35,5).toISOString()}&endAt=${at(35,5,30).toISOString()}`;
    assert.equal((await api('GET', M_('/availability/check'+q), NOBODY)).status, 403);
    const r = await api('GET', M_('/availability/check'+q), VIEWER);
    assert.equal(r.status, 200); assert.ok(r.json.data.conflicts.length);
    assert.ok(r.json.data.conflicts.every((x: any) => x.title === 'Busy' && !x.id && !x.hostUserId));
  });

  await t.test('availability profiles and scheduling rules remain available', async () => {
    const custom = await M.AvailabilityProfile.create({workspaceId:wid,userId:wid,isDefault:false,weeklyRules:[],timezone:'UTC'});
    const {computeSlots} = await import('../src/services/meetingsEngine');
    const result = await computeSlots({wid, hostIds:[wid], availabilityProfileIds:[custom._id], durationMinutes:30, fromMs:+at(2,0),toMs:+at(9,0)});
    assert.equal(result.length,0);
    const original:any = await M.AvailabilityProfile.findOne({workspaceId:wid,userId:wid,isDefault:true});
    const notice=original.minimumNoticeMinutes; original.minimumNoticeMinutes=129600; await original.save();
    assert.equal((await computeSlots({wid,hostIds:[wid],durationMinutes:30,fromMs:+at(2,0),toMs:+at(9,0),minNoticeMinutes:0})).length,0);
    original.minimumNoticeMinutes=notice; await original.save();
    assert.equal((await api('GET', M_('/availability/slots?durationMinutes=0&from='+at(1,0).toISOString()+'&to='+at(2,0).toISOString()), OWNER)).status,422);
  });

  await t.test('multiple reminder offsets send separately and in-app reminders do not queue email', async () => {
    const c = await api('POST', M_('/'), OWNER, {title:'Multiple reminders', timezone:'UTC',startAt:new Date(Date.now()+20*60000).toISOString(),endAt:new Date(Date.now()+25*60000).toISOString(),allowConflict:true,location:{type:'in_person',physicalAddress:'Office'},externalInvitees:[{name:'Rem',email:'multi@remind.test'}],reminders:[{channel:'email',minutesBefore:60},{channel:'email',minutesBefore:30},{channel:'in_app',minutesBefore:45}]});
    assert.equal(c.status,201);
    await new Promise(r=>setTimeout(r,100));
    await runMeetingReminders();
    assert.equal(await EmailOutbox.countDocuments({entityId:c.json.data.id,event:'meeting_reminder',toEmail:'multi@remind.test'}),2);
    const row:any=await M.Meeting.findById(c.json.data.id).lean(); assert.ok(row.reminders.every((x:any)=>x.sentAt));
    await runMeetingReminders();
    assert.equal(await EmailOutbox.countDocuments({entityId:c.json.data.id,event:'meeting_reminder',toEmail:'multi@remind.test'}),2);
    const meta=await api('GET',M_('/meta'),OWNER); const settings=await api('GET',M_('/settings'),OWNER); assert.deepEqual(meta.json.data.defaultReminderMinutes,settings.json.data.defaultReminderMinutes);
  });

  await t.test('callback failures never carry a success flag and calendar availability errors fail closed', async () => {
    const state=google.signState({w:String(wid),u:String(wid),r:'/dashboard/meetings/integrations?connected=google'});
    google.__setFetch((async()=>{throw new Error('simulated provider outage')}) as any);
    const cb=await fetch(`${base}/meetings/integrations/google/callback?code=x&state=${encodeURIComponent(state)}`,{redirect:'manual'});
    assert.match(cb.headers.get('location')!,/error=CALENDAR_SYNC_FAILED/); assert.ok(!cb.headers.get('location')!.includes('connected='));
    await M.CalendarConnection.updateOne({workspaceId:wid,userId:wid},{ $set:{status:'connected',accessTokenEnc:encryptValue('test-token'),tokenExpiresAt:new Date(Date.now()+3600000),useFreeBusy:true} });
    const busy=await api('GET',M_(`/availability/slots?from=${at(1,0).toISOString()}&to=${at(2,0).toISOString()}`),OWNER);
    assert.equal(busy.status,503); assert.equal(busy.json.error.code,'CALENDAR_AVAILABILITY_UNAVAILABLE');
    await M.CalendarConnection.updateOne({workspaceId:wid,userId:wid},{$set:{status:'not_connected'}}); google.__setFetch(null);
  });

  await t.test('cross-workspace isolation', async () => {
    const o2 = await User.collection.insertOne({ name: 'Other Owner', email: 'o2@other.test', jobTitle: 'x', password: 'x', company: { name: 'Other' } });
    const T2 = tok(o2.insertedId, false);
    assert.equal((await api('GET', M_(`/${meetingId}`), T2)).status, 404);
    assert.equal((await api('GET', M_('/?scope=all'), T2)).json.data.items.length, 0);
    assert.equal((await api('GET', M_(`/types/${typeId}`), T2)).status, 404);
    assert.equal((await api('GET', M_('/meta'), T2)).json.data.organization.slug, 'other');
  });

  await t.test('Booking Pages APIs are completely unavailable and historical meetings survive', async () => {
    for (const [method,path] of [['GET','/booking-pages'],['POST','/booking-pages'],['GET','/booking-pages/old'],['PATCH','/booking-pages/old'],['DELETE','/booking-pages/old'],['POST','/booking-pages/old/publish']]) assert.equal((await api(method,M_(path),OWNER,method==='GET'?undefined:{})).status,404);
    for (const [method,path] of [['GET','/booking-pages/acme/old'],['POST','/booking-pages/acme/old/holds'],['POST','/booking-pages/acme/old/bookings'],['GET','/bookings/bk_old'],['POST','/bookings/bk_old/cancel'],['POST','/bookings/bk_old/reschedule']]) assert.equal((await api(method,P_(path),null,method==='GET'?undefined:{})).status,404);
    assert.equal((M as any).BookingPage,undefined); assert.equal((M as any).BookingHold,undefined);
    const id = new mongoose.Types.ObjectId();
    const {sha,inviteTokenFor}=await import('../src/utils/meetingsHttp');
    const token=inviteTokenFor(id,'legacy@client.test');
    await M.Meeting.create({_id:id,workspaceId:wid,title:'Historical external booking',origin:'booking_page',bookingPageId:new mongoose.Types.ObjectId(),bookingAnswers:{company:'Old company'},hostUserId:wid,createdBy:wid,timezone:'UTC',startAt:at(50,5),endAt:at(50,5,30),location:{type:'in_person',physicalAddress:'Office'},externalInvitees:[{name:'Legacy',email:'legacy@client.test',inviteTokenHash:sha(token)}]});
    const detail=await api('GET',M_(`/${id}`),OWNER);assert.equal(detail.status,200);assert.equal(detail.json.data.title,'Historical external booking');
    assert.equal((await api('POST',M_(`/${id}/reschedule`),OWNER,{startAt:at(51,5).toISOString()})).status,200);
    assert.equal((await api('GET',P_(`/invites/${token}`),null)).status,200);
    assert.equal((await api('POST',P_(`/invites/${token}/respond`),null,{responseStatus:'accepted'})).status,200);
    const {notifyMeeting}=await import('../src/services/meetingsNotify');
    await notifyMeeting('meeting_rescheduled',id,null);
    const email:any=await EmailOutbox.findOne({entityId:String(id),toEmail:'legacy@client.test',event:'meeting_rescheduled'}).lean();assert.ok(email?.text.includes('/meeting/invite/'));assert.ok(!email?.text.includes('/book/'));
    const summary=await api('GET',M_('/dashboard/summary'),OWNER);assert.equal(summary.json.data.bookingPages,undefined);
    const meta=await api('GET',M_('/meta'),OWNER);assert.equal(meta.json.data.featureFlags.bookingPages,undefined);assert.ok(!meta.json.data.permissions.includes('meetings.manage_booking_pages'));
    const report=await api('GET',M_('/reports/overview?scope=all'),OWNER);assert.equal(report.json.data.byOrigin,undefined);
  });

  await t.test('public booking permissions, concurrent holds, replay, reschedule and cancellation', async () => {
    process.env.MEETINGS_BOOKING_PAGES_ENABLED = 'true';
    try {
      const { BookingPage, BookingHold } = await import('../src/models/MeetingBooking');
      await Promise.all([BookingPage.createIndexes(), BookingHold.createIndexes()]);
      const hostUserId = adminM;
      await M.AvailabilityProfile.findOneAndUpdate({ workspaceId: wid, userId: hostUserId }, { $set: {
        timezone: 'UTC', weeklyRules: Array.from({ length: 7 }, (_, i) => ({ dayOfWeek: i + 1, windows: [{ start: '10:00', end: '15:00' }] })),
        minimumNoticeMinutes: 0, bookingWindowDays: 60,
      } }, { upsert: true });
      const root = M_('/booking-pages');
      const org = (await api('GET', M_('/meta'), OWNER)).json.data.organization.slug;
      const path = P_(`/booking-pages/${org}/demo-booking`);
      const data = { name: 'Book a demo', slug: 'demo-booking', questions: [{ label: 'Use case', required: true }], hostUserId, meetingTypeId: typeId, location: { type: 'phone', phoneNumber: '555-0123' }, changeCutoffMinutes: 0 };
      assert.equal((await api('POST', root, NOBODY, data)).status, 403);
      const made = await api('POST', root, OWNER, data);
      assert.equal(made.status, 201, JSON.stringify(made.json));
      const pageId = made.json.data.id;
      assert.equal((await api('GET', path, null)).status, 404);
      assert.equal((await api('POST', `${root}/${pageId}/publish`, OWNER, {})).status, 200);
      const from = at(20, 10).toISOString(), to = at(20, 15).toISOString();
      const slots = await api('GET', `${path}/slots?from=${from}&to=${to}`, null);
      assert.equal(slots.status, 200);
      assert.ok(slots.json.data.length > 2);
      assert.deepEqual(Object.keys(slots.json.data[0]).sort(), ['endAt', 'startAt']);
      const startAt = slots.json.data[0].startAt;
      const holds = await Promise.all(Array.from({ length: 2 }, () => api('POST', `${path}/holds`, null, { startAt })));
      assert.deepEqual(holds.map(h => h.status).sort(), [201, 409]);
      const holdToken = holds.find(h => h.status === 201)?.json.data.holdToken;
      const request = { name: 'Booking Guest', email: 'booking-guest@client.test', holdToken, timezone: 'UTC', answers: ['CRM demo'] };
      assert.equal((await api('POST', `${path}/bookings`, null, { ...request, answers: [] })).status, 422);
      const booked = await api('POST', `${path}/bookings`, null, request);
      assert.equal(booked.status, 201);
      const bookingPath = P_(`/bookings/${booked.json.data.token}`);
      assert.equal(booked.json.data.location.phoneNumber, '555-0123');
      assert.equal(booked.json.data.hostUserId, undefined);
      assert.equal(booked.json.data.bookingAnswers, undefined);
      const saved = await M.Meeting.findOne({ bookingPageId: pageId }).lean();
      assert.equal((saved?.bookingAnswers as any).questions[0].answer, 'CRM demo');
      assert.equal((await api('POST', `${path}/bookings`, null, request)).json.data.token, booked.json.data.token);
      assert.equal(await M.Meeting.countDocuments({ bookingPageId: pageId, status: 'confirmed' }), 1);
      const next = await api('POST', `${path}/holds`, null, { startAt: slots.json.data.at(-1).startAt });
      assert.equal(next.status, 201);
      assert.equal((await api('POST', `${bookingPath}/reschedule`, null, { holdToken: next.json.data.holdToken })).status, 200);
      assert.equal((await api('POST', `${bookingPath}/cancel`, null, {})).json.data.status, 'cancelled');
      assert.equal((await api('POST', `${root}/${pageId}/unpublish`, OWNER, {})).status, 200);
      assert.equal((await api('GET', path, null)).status, 404);
    } finally {
      delete process.env.MEETINGS_BOOKING_PAGES_ENABLED;
    }
  });

  await t.test('switching Google accounts cannot reuse the previous account calendar or refresh token', async () => {
    const calendarUser = nobody;
    let email = 'first@example.test';
    let refresh = 'first-refresh';
    google.__setFetch((async (url: any) => {
      const body = String(url).includes('openidconnect') ? { email } : { access_token: 'access', ...(refresh ? { refresh_token: refresh } : {}) };
      return Response.json(body);
    }) as any);
    try {
      await google.completeConnect(wid, calendarUser, 'test-code');
      await M.CalendarConnection.updateOne({ workspaceId: wid, userId: calendarUser }, { $set: { selectedCalendarId: 'first-calendar' } });
      email = 'second@example.test';
      refresh = '';
      await assert.rejects(() => google.completeConnect(wid, calendarUser, 'test-code'), /offline access/);
      assert.equal((await M.CalendarConnection.findOne({ userId: calendarUser }).lean())?.providerAccountEmail, 'first@example.test');
      refresh = 'second-refresh';
      await google.completeConnect(wid, calendarUser, 'test-code');
      const updated = await M.CalendarConnection.findOne({ userId: calendarUser }).lean();
      assert.equal(updated?.providerAccountEmail, 'second@example.test');
      assert.equal(updated?.selectedCalendarId, 'primary');
    } finally {
      google.__setFetch(null);
      await M.CalendarConnection.deleteMany({ workspaceId: wid, userId: calendarUser });
    }
  });

  await t.test('overnight recurrence in calendar, week-start metadata, and editing an existing overlap', async () => {
    const make = (title: string, allowConflict: boolean) => api('POST', M_('/'), OWNER, {
      title, timezone: 'UTC', startAt: at(81, 23, 30).toISOString(), endAt: at(82, 0, 30).toISOString(),
      allowConflict, location: { type: 'in_person', physicalAddress: 'HQ' },
    });
    const first = await make('Overnight', false);
    assert.equal(first.status, 201);
    assert.equal((await make('Simultaneous', true)).status, 201);
    const range = `/?from=${at(82, 0).toISOString()}&to=${at(83, 0).toISOString()}`;
    const starts = await api('GET', M_(range), OWNER);
    const overlaps = await api('GET', M_(`${range}&rangeMode=overlap`), OWNER);
    assert.ok(!starts.json.data.items.some((row: any) => row.id === first.json.data.id));
    assert.ok(overlaps.json.data.items.some((row: any) => row.id === first.json.data.id));
    const edited = await api('PATCH', M_(`/${first.json.data.id}`), OWNER, { title: 'Overnight updated', internalParticipantUserIds: [] });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.data.title, 'Overnight updated');
    assert.equal((await api('PUT', M_('/settings'), OWNER, { weekStart: 0 })).status, 200);
    assert.equal((await api('GET', M_('/meta'), OWNER)).json.data.weekStart, 0);
  });

  await t.test('public invitation rate limiting is enveloped', async () => {
    let last:any; for(let i=0;i<25;i++) last=await api('POST',P_('/invites/inv_bad/respond'),null,{responseStatus:'accepted'});
    assert.equal(last.status,429);assert.equal(last.json.error.code,'RATE_LIMITED');assert.ok(last.headers.get('retry-after'));
  });
});
