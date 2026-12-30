import { Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import EmployeeTeam from '../models/EmployeeTeam';
import TeamMember from '../models/TeamMember';
import { syncTeamMembersToProjects } from '../services/projectTeams';

// ─── Employee Teams ─────────────────────────────────────────────────────────
// Named groups of employees, managed from the Employee Directory.
//   GET    /api/employees/teams                       list (members populated)
//   POST   /api/employees/teams                       create  { name, description?, memberIds? }
//   PUT    /api/employees/teams/:id                   rename / edit description
//   DELETE /api/employees/teams/:id                   soft-delete
//   POST   /api/employees/teams/:id/members           add     { memberIds }
//   DELETE /api/employees/teams/:id/members/:memberId remove one member
// Writes are owner/Admin only (enforced in the router). Reads follow the
// directory's visibility tiering: owner/Admin see every team, everyone else
// only the teams they themselves belong to.

const MEMBER_FIELDS = 'name email employeeCode status';
const NAME_MAX = 80;
const DESC_MAX = 500;

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  return {
    id: (req as any).userId,
    model: (req as any).accountType === 'member' ? 'TeamMember' : 'User',
  };
}

/** Owner / superadmin / Admin-accessLevel members see the whole workspace. */
async function isAdminTier(req: Request): Promise<boolean> {
  if ((req as any).accountType !== 'member') return true;
  const member = await TeamMember.findById((req as any).userId).select('role').populate('role', 'accessLevel').lean();
  return (member?.role as any)?.accessLevel === 'Admin';
}

/** Drops soft-deleted/removed employees that populate() nulled out, and adds memberCount. */
function shapeTeam(team: any) {
  const members = (team.members || []).filter(Boolean);
  return { ...team, members, memberCount: members.length };
}

async function loadTeam(workspaceId: any, id: string) {
  if (!isValidObjectId(id)) return null;
  const team = await EmployeeTeam.findOne({ _id: id, workspaceId, isDeleted: { $ne: true } })
    .populate({ path: 'members', match: { isDeleted: { $ne: true }, status: { $nin: ['suspended', 'archived'] } }, select: MEMBER_FIELDS })
    .lean();
  return team ? shapeTeam(team) : null;
}

/** Validates a name; returns the trimmed value or an error message. */
function parseName(raw: unknown): { value?: string; error?: string } {
  const value = String(raw ?? '').trim();
  if (!value) return { error: 'name is required' };
  if (value.length > NAME_MAX) return { error: `name must be ${NAME_MAX} characters or fewer` };
  return { value };
}

/**
 * Normalises memberIds → unique id strings and verifies every one is a live
 * employee of THIS workspace (so a crafted id can't pull in another tenant's user).
 */
async function parseMemberIds(workspaceId: any, raw: unknown): Promise<{ ids?: string[]; error?: string }> {
  if (raw === undefined || raw === null) return { ids: [] };
  if (!Array.isArray(raw)) return { error: 'memberIds must be an array' };
  const ids = [...new Set(raw.map((v) => String(v)))];
  if (ids.some((id) => !isValidObjectId(id))) return { error: 'memberIds contains an invalid id' };
  if (ids.length === 0) return { ids };
  const found = await TeamMember.countDocuments({ _id: { $in: ids }, invitedBy: workspaceId, isDeleted: { $ne: true } });
  if (found !== ids.length) return { error: 'One or more employees were not found in this workspace' };
  return { ids };
}

// ─── LIST ───────────────────────────────────────────────────────────────────
export async function listTeams(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter: Record<string, any> = { workspaceId, isDeleted: { $ne: true } };
    if (!(await isAdminTier(req))) filter.members = (req as any).userId;

    const teams = await EmployeeTeam.find(filter)
      .collation({ locale: 'en' })
      .sort({ name: 1 })
      .populate({ path: 'members', match: { isDeleted: { $ne: true }, status: { $nin: ['suspended', 'archived'] } }, select: MEMBER_FIELDS })
      .lean();
    res.json({ teams: teams.map(shapeTeam) });
  } catch (err) {
    console.error('[employees/teams/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── CREATE ─────────────────────────────────────────────────────────────────
export async function createTeam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, description, memberIds } = req.body || {};

    const n = parseName(name);
    if (n.error) { res.status(400).json({ message: n.error }); return; }
    if (description != null && String(description).length > DESC_MAX) {
      res.status(400).json({ message: `description must be ${DESC_MAX} characters or fewer` });
      return;
    }
    const m = await parseMemberIds(workspaceId, memberIds);
    if (m.error) { res.status(400).json({ message: m.error }); return; }

    const actor = currentActor(req);
    const created = await EmployeeTeam.create({
      workspaceId,
      name: n.value,
      description: description ? String(description).trim() : '',
      members: m.ids,
      createdBy: actor.id,
      createdByModel: actor.model,
    });
    res.status(201).json({ message: 'Team created', team: await loadTeam(workspaceId, String(created._id)) });
  } catch (err: any) {
    if (err.code === 11000) { res.status(409).json({ message: 'A team with this name already exists' }); return; }
    console.error('[employees/teams/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── UPDATE (name / description) ────────────────────────────────────────────
export async function updateTeam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const teamId = String(req.params.id);
    const { name, description } = req.body || {};
    if (!isValidObjectId(teamId)) { res.status(404).json({ message: 'Team not found' }); return; }

    const update: Record<string, any> = {};
    if (name !== undefined) {
      const n = parseName(name);
      if (n.error) { res.status(400).json({ message: n.error }); return; }
      update.name = n.value;
    }
    if (description !== undefined) {
      if (String(description ?? '').length > DESC_MAX) {
        res.status(400).json({ message: `description must be ${DESC_MAX} characters or fewer` });
        return;
      }
      update.description = String(description ?? '').trim();
    }
    if (Object.keys(update).length === 0) { res.status(400).json({ message: 'Nothing to update' }); return; }

    const updated = await EmployeeTeam.findOneAndUpdate(
      { _id: teamId, workspaceId, isDeleted: { $ne: true } },
      { $set: update },
      { returnDocument: 'after' }
    );
    if (!updated) { res.status(404).json({ message: 'Team not found' }); return; }
    res.json({ message: 'Team updated', team: await loadTeam(workspaceId, teamId) });
  } catch (err: any) {
    if (err.code === 11000) { res.status(409).json({ message: 'A team with this name already exists' }); return; }
    console.error('[employees/teams/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── DELETE (soft) ──────────────────────────────────────────────────────────
export async function deleteTeam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const teamId = String(req.params.id);
    if (!isValidObjectId(teamId)) { res.status(404).json({ message: 'Team not found' }); return; }
    const team = await EmployeeTeam.findOneAndUpdate(
      { _id: teamId, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!team) { res.status(404).json({ message: 'Team not found' }); return; }
    res.json({ message: 'Team deleted' });
  } catch (err) {
    console.error('[employees/teams/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── ADD MEMBERS ────────────────────────────────────────────────────────────
export async function addTeamMembers(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const teamId = String(req.params.id);
    if (!isValidObjectId(teamId)) { res.status(404).json({ message: 'Team not found' }); return; }

    const m = await parseMemberIds(workspaceId, req.body?.memberIds);
    if (m.error) { res.status(400).json({ message: m.error }); return; }
    if (!m.ids || m.ids.length === 0) { res.status(400).json({ message: 'memberIds must contain at least one employee' }); return; }

    // $addToSet → adding someone already in the team is a harmless no-op.
    const updated = await EmployeeTeam.findOneAndUpdate(
      { _id: teamId, workspaceId, isDeleted: { $ne: true } },
      { $addToSet: { members: { $each: m.ids } } },
      { returnDocument: 'after' }
    );
    if (!updated) { res.status(404).json({ message: 'Team not found' }); return; }
    // Anyone who joins a team joins every project that team works on.
    try { await syncTeamMembersToProjects(workspaceId, teamId); }
    catch (e) { console.error('[employees/teams/addMembers] project sync failed', e); }
    res.json({ message: 'Members added', team: await loadTeam(workspaceId, teamId) });
  } catch (err) {
    console.error('[employees/teams/addMembers]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── REMOVE MEMBER ──────────────────────────────────────────────────────────
export async function removeTeamMember(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const id = String(req.params.id);
    const memberId = String(req.params.memberId);
    if (!isValidObjectId(id)) { res.status(404).json({ message: 'Team not found' }); return; }
    if (!isValidObjectId(memberId)) { res.status(400).json({ message: 'Invalid member id' }); return; }

    const updated = await EmployeeTeam.findOneAndUpdate(
      { _id: id, workspaceId, isDeleted: { $ne: true } },
      { $pull: { members: memberId } },
      { returnDocument: 'after' }
    );
    if (!updated) { res.status(404).json({ message: 'Team not found' }); return; }
    res.json({ message: 'Member removed', team: await loadTeam(workspaceId, id) });
  } catch (err) {
    console.error('[employees/teams/removeMember]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
