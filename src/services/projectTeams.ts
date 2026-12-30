import mongoose from 'mongoose';
import EmployeeTeam from '../models/EmployeeTeam';
import Sprint from '../models/Sprint';
import Project from '../models/Project';

/**
 * Project teams — see IProjectTeam in models/Project.ts.
 *
 * A project may carry several teams (Tech, SEO, Marketing) alongside people who
 * are on no team. It is still ONE project: one backlog, one board, one set of
 * sprints and one run of task keys. A team is a field on a task - "which team
 * does this" - and decides who can be its MAIN person; anyone on the project can
 * be added as an extra person. Everything here is pure or a small lookup so the
 * controllers share one set of rules.
 */

/** 2–6 chars, starts with a letter. Joined to the project key: CWD-TECH-1. */
export const TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,5}$/;

/**
 * Suggest a key from a team name: "Tech" → TECH, "Search Engine Optimisation" →
 * SEO (initials), "Marketing" → MARKET. De-duplicated against `taken`.
 */
export function deriveTeamKey(name: string, taken: Set<string>): string {
  const words = String(name || '').toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  let base = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] || 'TEAM');
  base = base.replace(/^[0-9]+/, '').slice(0, 6);
  if (base.length < 2) base = (base + 'TM').slice(0, 2);

  let candidate = base;
  for (let i = 2; taken.has(candidate); i++) {
    const suffix = String(i);
    candidate = base.slice(0, 6 - suffix.length) + suffix;
  }
  return candidate;
}

/** The project's entry for a team, or null. */
export function projectTeam(project: any, teamId: any): { teamId: any; key: string; taskSeq: number } | null {
  if (!teamId) return null;
  return (project?.teams || []).find((t: any) => String(t.teamId) === String(teamId)) ?? null;
}

export function projectHasTeams(project: any): boolean {
  return Array.isArray(project?.teams) && project.teams.length > 0;
}

/**
 * Which team does a NEW task land in?
 *  - the one asked for (it must be on the project), or
 *  - none: a team is optional, so nothing is picked for you.
 * A project with no teams stays team-less (and rejects a teamId).
 */
export function resolveTeamChoice(
  project: any,
  requested: any,
): { ok: true; team: { teamId: any; key: string; taskSeq: number } | null } | { ok: false; status: number; message: string } {
  if (!requested) return { ok: true, team: null };
  if (!projectHasTeams(project)) return { ok: false, status: 400, message: 'This project has no teams — add a team to the project first' };
  const t = projectTeam(project, requested);
  if (!t) return { ok: false, status: 400, message: 'That team is not on this project' };
  return { ok: true, team: t };
}

/** Live (non-deleted) teams of a workspace, by id. */
export async function loadWorkspaceTeams(workspaceId: any, ids: any[]): Promise<any[]> {
  const valid = ids.filter((i) => mongoose.isValidObjectId(i));
  if (!valid.length) return [];
  return EmployeeTeam.find({ _id: { $in: valid }, workspaceId, isDeleted: false }).lean();
}

/**
 * May this person be the MAIN person on a task of this team? Team members, plus the workspace
 * owner (who is not an employee, so is never on a team but can always be
 * assigned work).
 */
export async function assigneeAllowedInTeam(
  workspaceId: any,
  teamId: any,
  assignee: { id: any; model?: string | null } | null,
): Promise<boolean> {
  if (!assignee || !teamId) return true;
  if (assignee.model === 'User' && String(assignee.id) === String(workspaceId)) return true;
  const team: any = await EmployeeTeam.findOne({ _id: teamId, workspaceId, isDeleted: false }).select('members').lean();
  if (!team) return false;
  return (team.members || []).some((m: any) => String(m) === String(assignee.id));
}

/**
 * Add `name`, `memberIds`, `memberCount` to each project's teams[] so the client
 * can render team chips and filter assignee pickers without a second request.
 */
export async function hydrateProjectTeams(projects: any[]): Promise<void> {
  const ids = new Set<string>();
  for (const p of projects) for (const t of p.teams || []) ids.add(String(t.teamId));
  if (!ids.size) { for (const p of projects) p.teams = p.teams || []; return; }

  const rows: any[] = await EmployeeTeam.find({ _id: { $in: [...ids] } }).select('name members isDeleted').lean();
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  for (const p of projects) {
    p.teams = (p.teams || []).map((t: any) => {
      const row = byId.get(String(t.teamId));
      return {
        ...t,
        name: row?.name ?? 'Deleted team',
        isDeleted: !row || !!row.isDeleted,
        memberIds: (row?.members || []).map((m: any) => String(m)),
        memberCount: (row?.members || []).length,
      };
    });
  }
}

/** TeamMember ids from `teamMembers` that are not yet in `projectMembers` (pure). */
export function missingTeamMembers(teamMembers: any[], projectMembers: { memberId: any }[]): string[] {
  const on = new Set((projectMembers || []).map((m) => String(m.memberId)));
  const out: string[] = [];
  for (const m of teamMembers || []) {
    const id = String(m);
    if (!on.has(id)) { on.add(id); out.push(id); }
  }
  return out;
}

/**
 * Keep project membership in step with a team: everyone now on the team joins
 * every project that carries it. Adds only (someone leaving a team keeps their
 * history on the project; they simply stop being assignable to that team's
 * work, because the assignee pool is read from the team itself).
 *
 * Each person is pushed with a conditional update, so two syncs racing can
 * never add the same member twice. Returns how many people were added.
 */
export async function syncTeamMembersToProjects(workspaceId: any, teamId: any): Promise<number> {
  const team: any = await EmployeeTeam.findOne({ _id: teamId, workspaceId, isDeleted: false }).select('members').lean();
  if (!team?.members?.length) return 0;
  const projects: any[] = await Project.find({ workspaceId, isDeleted: false, 'teams.teamId': teamId }).select('members').lean();

  let added = 0;
  for (const p of projects) {
    for (const id of missingTeamMembers(team.members, p.members)) {
      const r = await Project.updateOne(
        { _id: p._id, 'members.memberId': { $ne: id } },
        { $push: { members: { memberId: id, memberModel: 'TeamMember', projectRole: 'member', addedAt: new Date() } } },
      );
      added += r.modifiedCount;
    }
  }
  return added;
}

/** Backfill for projects whose teams gained people before this sync existed. Best-effort, boot-time. */
export async function syncAllProjectTeams(): Promise<void> {
  try {
    const projects: any[] = await Project.find({ isDeleted: false, 'teams.0': { $exists: true } }).select('workspaceId teams.teamId').lean();
    let added = 0;
    for (const p of projects) for (const t of p.teams) added += await syncTeamMembersToProjects(p.workspaceId, t.teamId);
    if (added) console.log(`[projectTeams] synced ${added} team member(s) into their projects`);
  } catch (err: any) {
    console.warn('[projectTeams] team member backfill failed:', err?.message);
  }
}

/** True when a duplicate-key error came from the legacy one-active-sprint-per-project index. */
export function isLegacySprintIndexError(err: any): boolean {
  return err?.code === 11000 && /projectId_1_status_1/.test(String(err?.message || ''));
}

/**
 * Called (awaited) at boot BEFORE the server accepts requests: drop the legacy
 * index and make sure the per-team one exists. startSprint also retries once
 * if it ever meets the legacy index anyway (e.g. an index recreated by a
 * restore), so a second team's sprint can never be blocked by it.
 */
export async function ensureSprintIndexes(): Promise<void> {
  await dropLegacySprintIndex();
  try { await Sprint.createIndexes(); } catch (err: any) {
    console.warn('[projectTeams] could not build sprint indexes:', err?.message);
  }
}

/**
 * The old unique index was { projectId, status } WHERE status = active — one
 * active sprint per project. With teams it is one per project PER TEAM, so the
 * old index would stop a second team from ever starting a sprint. Idempotent;
 * safe to call on every boot.
 */
export async function dropLegacySprintIndex(): Promise<void> {
  try {
    const indexes = await Sprint.collection.indexes();
    const legacy = indexes.find((i: any) => {
      const k = Object.keys(i.key || {});
      return k.length === 2 && i.key.projectId === 1 && i.key.status === 1 && i.unique;
    });
    if (legacy?.name) {
      await Sprint.collection.dropIndex(legacy.name);
      console.log(`[projectTeams] dropped legacy sprint index ${legacy.name}`);
    }
  } catch (err: any) {
    // Collection may not exist yet on a fresh database — nothing to drop.
    if (err?.codeName !== 'NamespaceNotFound' && err?.code !== 26) {
      console.warn('[projectTeams] could not drop legacy sprint index:', err?.message);
    }
  }
}
