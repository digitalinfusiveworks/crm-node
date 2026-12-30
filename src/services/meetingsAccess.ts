import { Request } from 'express';
import mongoose from 'mongoose';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import EmployeeTeam from '../models/EmployeeTeam';
import { MeetingSettings } from '../models/Meetings';
import { E, oid, sha } from '../utils/meetingsHttp';
import { grants } from '../utils/permissionKey';
import { isValidTimeZone } from '../utils/meetingsTime';

export const MEETING_PERMISSIONS = [
  ['view_own', 'View own meetings', 'See meetings they host, created or take part in'],
  ['view_team', 'View team meetings', 'See meetings of the teams assigned to them'],
  ['view_all', 'View all meetings', 'See every meeting in the workspace'],
  ['create', 'Schedule meetings', 'Create meetings and follow-ups'],
  ['update_own', 'Edit own meetings', 'Edit, reschedule, complete or mark no-show on meetings they host or created'],
  ['update_all', 'Edit any meeting', 'Edit, reschedule, complete or mark no-show on any visible meeting'],
  ['cancel_own', 'Cancel own meetings', 'Cancel meetings they host or created'],
  ['cancel_all', 'Cancel any meeting', 'Cancel any visible meeting'],
  ['manage_participants', 'Manage participants', 'Add or remove participants and invitees; use the Participants page'],
  ['add_notes', 'Add meeting notes', 'Write internal notes and outcomes'],
  ['manage_booking_pages', 'Manage booking pages', 'Create and publish public scheduling pages'],
  ['manage_types', 'Manage meeting types', 'Create, edit and archive meeting types'],
  ['manage_availability_own', 'Manage own availability', 'Working hours, time off and scheduling rules for themselves'],
  ['manage_availability_team', 'Manage team availability', 'Edit availability on behalf of other people'],
  ['manage_integrations_own', 'Manage own calendar', 'Connect or disconnect their own Google Calendar'],
  ['manage_integrations_org', 'Manage organization calendars', 'See and manage calendar connections across the workspace'],
  ['view_reports', 'View meeting reports', 'Meeting analytics and exports within their visibility'],
  ['manage_settings', 'Manage Meetings settings', 'Workspace defaults, policies and notification rules'],
] as const;
export const MEETING_MODULE_SEEDS = MEETING_PERMISSIONS.map(([k, label, description]) => ({ key: `meetings.${k}`, label, description }));

export interface Actor {
  userId: mongoose.Types.ObjectId; workspaceId: mongoose.Types.ObjectId;
  isOwner: boolean; model: 'User' | 'TeamMember'; perms: Set<string>;
  name: string; email: string;
}

/** Resolve who is calling and which meetings.* keys they hold. Owners and Admin-access roles hold all. */
export async function actorOf(req: Request): Promise<Actor> {
  const r: any = req;
  const wid = oid(r.workspaceId), uid = oid(r.userId);
  if (!wid || !uid) throw E.forbidden();
  if (r.accountType !== 'member') {
    const u: any = await User.findById(uid).select('name email').lean();
    return { userId: uid, workspaceId: wid, isOwner: true, model: 'User', perms: new Set(MEETING_PERMISSIONS.map(p => p[0])), name: u?.name || '', email: u?.email || '' };
  }
  const m: any = await TeamMember.findById(uid).select('name email permissions role').populate('role', 'accessLevel').lean();
  if (!m) throw E.forbidden();
  const perms = new Set<string>();
  const admin = m.role?.accessLevel === 'Admin';
  for (const [k] of MEETING_PERMISSIONS) {
    if (admin || grants(m.permissions, `meetings.${k}`, 'read')) perms.add(k);
  }
  return { userId: uid, workspaceId: wid, isOwner: false, model: 'TeamMember', perms, name: m.name, email: m.email };
}
export const can = (a: Actor, k: string) => a.perms.has(k);
export function need(a: Actor, ...keys: string[]) { if (!keys.some(k => a.perms.has(k))) throw E.forbidden(); }

export interface Person { id: string; name: string; email: string; model: 'User' | 'TeamMember'; teamIds: string[]; }

export async function directory(wid: mongoose.Types.ObjectId): Promise<Person[]> {
  const [owner, members, teams] = await Promise.all([
    User.findById(wid).select('name email').lean() as any,
    TeamMember.find({ invitedBy: wid, isDeleted: { $ne: true }, status: { $nin: ['suspended', 'archived'] } }).select('name email').lean() as any,
    EmployeeTeam.find({ workspaceId: wid, isDeleted: { $ne: true } }).select('name members').lean() as any,
  ]);
  const teamOf = new Map<string, string[]>();
  for (const t of teams) for (const m of t.members || []) { const k = String(m); (teamOf.get(k) || teamOf.set(k, []).get(k)!).push(String(t._id)); }
  const out: Person[] = [];
  if (owner) out.push({ id: String(owner._id), name: owner.name, email: owner.email, model: 'User', teamIds: teamOf.get(String(owner._id)) || [] });
  for (const m of members) out.push({ id: String(m._id), name: m.name, email: m.email, model: 'TeamMember', teamIds: teamOf.get(String(m._id)) || [] });
  return out;
}
export async function teamsOf(wid: mongoose.Types.ObjectId) {
  const t: any[] = await EmployeeTeam.find({ workspaceId: wid, isDeleted: { $ne: true } }).select('name').sort({ name: 1 }).lean() as any;
  return t.map(x => ({ id: String(x._id), name: x.name }));
}
export const brief = (p?: Person | null) => (p ? { id: p.id, name: p.name, email: p.email } : null);

/** The meetings this actor may see: my | team | all, clamped to their view_* permissions. */
export async function visibility(a: Actor, scope: string, dir?: Person[]): Promise<any> {
  const me = a.userId;
  const mine = { $or: [{ hostUserId: me }, { createdBy: me }, { internalParticipantUserIds: me }] };
  const protect=(q:any)=>({$and:[q,{$or:[{origin:{$ne:'google'}},{hostUserId:me}]}]});
  const wantAll = scope === 'all', wantTeam = scope === 'team';
  if (wantAll) { need(a, 'view_all'); return protect({}); }
  if (wantTeam) {
    if (can(a, 'view_all')) { /* team view for an all-viewer is still just their teams */ }
    else need(a, 'view_team');
    const people = dir || await directory(a.workspaceId);
    const my = people.find(p => p.id === String(me));
    const ids = people.filter(p => my?.teamIds.some(t => p.teamIds.includes(t))).map(p => oid(p.id)!);
    return protect({ $or: [{ hostUserId: { $in: ids } }, { internalParticipantUserIds: { $in: ids } }, ...mine.$or] });
  }
  if (!can(a, 'view_own') && !can(a, 'view_team') && !can(a, 'view_all')) throw E.forbidden();
  return protect(mine);
}
export const isOwnMeeting = (a: Actor, m: any) =>
  String(m.hostUserId) === String(a.userId) || String(m.createdBy) === String(a.userId);

export function canEdit(a: Actor, m: any) { if(m.origin==='google' && (String(m.hostUserId)!==String(a.userId)||m.calendar?.readOnly))return false;return can(a, 'update_all') || (can(a, 'update_own') && isOwnMeeting(a, m)); }
export function canCancel(a: Actor, m: any) { if(m.origin==='google' && (String(m.hostUserId)!==String(a.userId)||m.calendar?.readOnly))return false;return can(a, 'cancel_all') || (can(a, 'cancel_own') && isOwnMeeting(a, m)); }

// ── Settings / organisation ───────────────────────────────────────────────────
export async function getSettings(wid: mongoose.Types.ObjectId): Promise<any> {
  let s: any = await MeetingSettings.findOne({ workspaceId: wid }).lean();
  if (s?.orgSlug) return s;
  const owner: any = await User.findById(wid).select('name company').lean();
  const base = (owner?.company?.name || owner?.name || 'workspace').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workspace';
  for (let i = 0; i < 8; i++) {
    const slug = i === 0 ? base : `${base}-${sha(String(wid) + i).slice(0, 4)}`;
    try {
      s = await MeetingSettings.findOneAndUpdate({ workspaceId: wid }, { $set: { orgSlug: slug }, $setOnInsert: { workspaceId: wid } }, { upsert: true, returnDocument: 'after' }).lean();
      if (s?.orgSlug === slug) return s;
    } catch (e: any) { if (e?.code !== 11000) throw e; }
  }
  throw new Error('Could not allocate organization slug');
}
export async function workspaceTz(wid: mongoose.Types.ObjectId, s?: any): Promise<string> {
  const st = s || await getSettings(wid);
  return isValidTimeZone(st.defaultTimezone) ? st.defaultTimezone : 'Asia/Kolkata';
}
export async function orgInfo(wid: mongoose.Types.ObjectId, s?: any) {
  const st = s || await getSettings(wid);
  const o: any = await User.findById(wid).select('name company').lean();
  return { name: o?.company?.name || o?.name || 'Workspace', slug: st.orgSlug, logoUrl: null as string | null, primaryColor: '#6d54f4' };
}
export const publicBase = () => (process.env.PUBLIC_APP_URL || process.env.CLIENT_URL || 'https://apps.cubigent.com').replace(/\/+$/, '');
