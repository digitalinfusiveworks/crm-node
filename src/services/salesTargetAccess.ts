import { Request } from 'express';
import { isValidObjectId } from 'mongoose';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import EmployeeTeam from '../models/EmployeeTeam';
import { getReportingSubtreeIds } from '../utils/recordVisibility';
export function fail(message: string, status = 400): never { throw Object.assign(new Error(message), { status }); }
export function objectId(value: any) { if (typeof value !== 'string' || !isValidObjectId(value)) fail('Invalid record ID'); return value; }
export async function context(req: Request) {
  const r = req as any;
  if (!r.workspaceId || !['owner', 'member'].includes(r.accountType)) fail('Workspace account required', 403);
  const workspaceId = String(r.workspaceId), actorId = String(r.userId);
  const member = r.accountType === 'member' ? await TeamMember.findOne({ _id: actorId, invitedBy: workspaceId, isDeleted: { $ne: true } }).populate('role', 'accessLevel').lean() : null;
  if (r.accountType === 'member' && !member) fail('Workspace membership required', 403);
  const full = r.accountType === 'owner' || (member?.role as any)?.accessLevel === 'Admin';
  const manager = full || (member?.role as any)?.accessLevel === 'Manager';
  const visibleIds = full ? null : await getReportingSubtreeIds(actorId, workspaceId);
  return { workspaceId, actorId, full, manager, visibleIds };
}
export type Context = Awaited<ReturnType<typeof context>>;
export function visiblePerson(c: Context, id: any, model: string) {
  return c.full || (model === 'TeamMember' && c.visibleIds!.includes(String(id)));
}
export function wholeTarget(c: Context, t: any) {
  return c.full || (t.participants.length > 0 && t.participants.every((p: any) => visiblePerson(c, p.ownerId, p.ownerModel)));
}
export function management(c: Context) { if (!c.manager) fail('Only a sales manager or admin can manage sales targets and goals', 403); }
export async function resolvePerson(c: Context, rawId: any, rawModel: any) {
  const ownerId = objectId(String(rawId || '')), ownerModel = String(rawModel || '');
  if (!visiblePerson(c, ownerId, ownerModel)) fail('Owner is outside your reporting scope', 403);
  if (ownerModel === 'User') {
    if (ownerId !== c.workspaceId) fail('Owner belongs to another workspace');
    const u = await User.findById(ownerId).select('name').lean();
    if (!u) fail('Owner not found');
    return { ownerId, ownerModel, name: u.name };
  }
  if (ownerModel !== 'TeamMember') fail('Invalid owner type');
  const m = await TeamMember.findOne({ _id: ownerId, invitedBy: c.workspaceId, isDeleted: { $ne: true }, status: { $nin: ['suspended', 'archived'] } }).select('name').lean();
  if (!m) fail('Active workspace member not found');
  return { ownerId, ownerModel, name: m.name };
}
export async function resolveAssignment(c: Context, data: any) {
  const ownerType = String(data.ownerType), ownerId = objectId(String(data.ownerId || ''));
  if (ownerType === 'Individual') {
    const person = await resolvePerson(c, ownerId, data.ownerModel);
    return { ownerType, ownerId, ownerModel: person.ownerModel, ownerName: person.name, participants: [person] };
  }
  if (ownerType !== 'Team') fail('Assign targets to an Individual or Team');
  const group = await EmployeeTeam.findOne({ _id: ownerId, workspaceId: c.workspaceId, isDeleted: { $ne: true } }).lean();
  if (!group) fail('Assignment group not found');
  const filter = { invitedBy: c.workspaceId, isDeleted: { $ne: true }, status: { $nin: ['suspended', 'archived'] as const }, _id: { $in: group.members } };
  const members = await TeamMember.find(filter).select('_id name').lean();
  const participants: any[] = members.map(m => ({ ownerId: m._id, ownerModel: 'TeamMember', name: m.name }));
  if (!participants.length) fail('Choose a group with active employees');
  if (participants.some(p => !visiblePerson(c, p.ownerId, p.ownerModel))) fail('All group members must be in your reporting scope', 403);
  return { ownerType, ownerId, ownerModel: 'EmployeeTeam', ownerName: group.name, participants };
}
