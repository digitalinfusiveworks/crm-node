import { Meeting, MeetingActivity, OPEN_STATUSES } from '../models/Meetings';
import { handle, E, MeetingsError, sha } from '../utils/meetingsHttp';
import { orgInfo } from '../services/meetingsAccess';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
const iso = (d: any) => new Date(d).toISOString();
async function hostName(id: any) {
  const [u, t]: any[] = await Promise.all([User.findById(id).select('name').lean(), TeamMember.findById(id).select('name').lean()]);
  return (u || t)?.name || null;
}

// ── External invitee links ───────────────────────────────────────────────────────────────
async function byInvite(t: string) {
  const h = sha(String(t));
  const m: any = String(t).startsWith('inv_') ? await Meeting.findOne({ 'externalInvitees.inviteTokenHash': h }) : null;
  const inv = m?.externalInvitees.find((i: any) => i.inviteTokenHash === h);
  if (!m || !inv) throw new MeetingsError(404, 'MEETING_NOT_FOUND', "This invitation link isn't valid."); return { m, inv };
}
export const getInvite = handle(async (c) => {
  const { m, inv } = await byInvite(c.params.token); const org = await orgInfo(m.workspaceId); const l = m.location || {};
  return { data: { title: m.title, status: m.status, startAt: iso(m.startAt), endAt: iso(m.endAt), timezone: m.timezone, hostName: await hostName(m.hostUserId), location: { type: l.type, joinUrl: l.type === 'google_meet' ? l.joinUrl || null : l.type === 'custom_link' ? l.customUrl : null, phoneNumber: l.phoneNumber || null, physicalAddress: l.physicalAddress || null }, invitee: { name: inv.name, email: inv.email, responseStatus: inv.responseStatus }, organization: { name: org.name, logoUrl: org.logoUrl, primaryColor: org.primaryColor } } };
});
export const respondInvite = handle(async (c) => {
  const { m, inv } = await byInvite(c.params.token);
  if (!['accepted', 'declined', 'tentative'].includes(c.body.responseStatus)) throw E.invalid({ responseStatus: 'Choose accept, decline or maybe.' });
  if (!OPEN_STATUSES.includes(m.status)) throw E.conflict('This meeting is no longer open.');
  await Meeting.updateOne({ _id: m._id }, { $set: { 'externalInvitees.$[i].responseStatus': c.body.responseStatus } }, { arrayFilters: [{ 'i.inviteTokenHash': inv.inviteTokenHash }] });
  await MeetingActivity.create({ workspaceId: m.workspaceId, meetingId: m._id, actorUserId: m.hostUserId, action: 'invitee.responded', description: `${inv.name || inv.email} responded: ${c.body.responseStatus}`, metadata: {} });
  return { data: { responseStatus: c.body.responseStatus } };
});

