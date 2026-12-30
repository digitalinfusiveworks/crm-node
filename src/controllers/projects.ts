import { syncAutoTimers } from '../services/autoTimer';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Project, {
  PROJECT_STATUSES, PROJECT_PRIORITIES, PROJECT_ROLES,
  PROJECT_VISIBILITIES, BILLING_MODELS, SWIMLANES,
} from '../models/Project';
import Milestone, { MILESTONE_STATUSES } from '../models/Milestone';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import Client from '../models/Client';
import Task from '../models/Task';
import Sprint from '../models/Sprint';
import {
  TEAM_KEY_PATTERN, deriveTeamKey, loadWorkspaceTeams, hydrateProjectTeams,
} from '../services/projectTeams';
import { refreshProjectProgress, refreshSubtaskCounters } from '../services/projectHelpers';
import { istDateTimeParts, startOfISTDay } from '../utils/istDate';
import { sendErrorResponse } from '../utils/errorResponse';
import {
  seedStatusesFor, seedSettingsFor, isProjectTemplate, normalizeTaskStatuses,
  STATUS_CATEGORIES, type ProjectTemplate,
} from '../config/projectTemplates';
import { getProjectAccessFilter, canWriteProject, isOwnerOrAdmin } from '../utils/projectVisibility';
import { assertProjectQuota, QuotaExceededError } from '../utils/quotas';
import { createActivityNotification } from '../services/notificationService';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** "14 Jun 2026, 09:32" — the audit-trail format used across the CRM. */
function fmtDateTime(d: Date): string {
  // Always IST, whatever the server's own time zone.
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const p = istDateTimeParts(d);
  return `${p.day} ${months[Number(p.month) - 1]} ${p.year}, ${p.hour}:${p.minute}`;
}

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  return {
    id: (req as any).userId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

async function resolveActorName(id?: any, model?: string): Promise<string> {
  if (!id) return 'Someone';
  if (model === 'TeamMember') {
    const m = await TeamMember.findById(id).select('name').lean();
    return m?.name || 'Someone';
  }
  const u = await User.findById(id).select('name').lean();
  return u?.name || 'Someone';
}

/** Newest-first activity, capped so a long-lived project's document can't grow unbounded. */
const ACTIVITY_CAP = 300;
function pushActivity(project: any, entry: { text: string; actor?: string; type?: string }): void {
  project.activity.unshift({ at: new Date(), ...entry } as any);
  if (project.activity.length > ACTIVITY_CAP) project.activity.length = ACTIVITY_CAP;
  project.lastActivityAt = new Date();
}

function slugKeyFromName(name: string): string {
  const words = String(name || '').trim().toUpperCase().replace(/[^A-Z0-9 ]/g, '').split(/\s+/).filter(Boolean);
  if (!words.length) return 'PRJ';
  if (words.length === 1) return words[0].slice(0, 4);
  return words.map((w) => w[0]).join('').slice(0, 4);
}

/** Suggest a free key derived from the name, e.g. "Website Revamp" → WR, WR2, WR3… */
async function suggestKey(workspaceId: string, name: string): Promise<string> {
  const base = slugKeyFromName(name);
  for (let i = 0; i < 100; i++) {
    const candidate = i === 0 ? base : `${base}${i + 1}`;
    const clash = await Project.findOne({ workspaceId, key: candidate, isDeleted: false }).select('_id').lean();
    if (!clash) return candidate;
  }
  return `${base}${Date.now().toString().slice(-4)}`;
}

const KEY_PATTERN = /^[A-Z][A-Z0-9]{1,7}$/;

/** Resolve a person reference to the dual-ref pair used everywhere in this codebase. */
async function resolvePerson(
  workspaceId: string,
  id: any,
  model?: string,
): Promise<{ id: mongoose.Types.ObjectId; model: 'User' | 'TeamMember' } | null> {
  if (!id || !mongoose.isValidObjectId(id)) return null;

  if (model === 'User' || String(id) === String(workspaceId)) {
    const u = await User.findById(id).select('_id').lean();
    return u ? { id: u._id as any, model: 'User' } : null;
  }
  const m = await TeamMember.findOne({ _id: id, invitedBy: workspaceId, isDeleted: false }).select('_id').lean();
  if (m) return { id: m._id as any, model: 'TeamMember' };

  const u = await User.findById(id).select('_id').lean();
  return u ? { id: u._id as any, model: 'User' } : null;
}

/** Hydrate people refs for the response — the frontend should never do a second round trip for a name. */
async function hydratePeople(projects: any[]): Promise<void> {
  const userIds = new Set<string>();
  const memberIds = new Set<string>();

  for (const p of projects) {
    if (p.ownerModel === 'User') userIds.add(String(p.ownerId)); else memberIds.add(String(p.ownerId));
    for (const m of p.members || []) {
      if (m.memberModel === 'User') userIds.add(String(m.memberId)); else memberIds.add(String(m.memberId));
    }
  }

  const [users, members] = await Promise.all([
    User.find({ _id: { $in: [...userIds] } }).select('name email jobTitle').lean(),
    TeamMember.find({ _id: { $in: [...memberIds] } }).select('name email status').lean(),
  ]);

  const byId = new Map<string, any>();
  for (const u of users)   byId.set(String(u._id), { _id: u._id, name: u.name, email: u.email, jobTitle: (u as any).jobTitle });
  // `inactive` = suspended or archived: still resolves a name on old records, but
  // the UI leaves them out of every picker.
  for (const m of members) byId.set(String(m._id), { _id: m._id, name: m.name, email: m.email, inactive: ['suspended', 'archived'].includes((m as any).status) });

  for (const p of projects) {
    p.owner = byId.get(String(p.ownerId)) || null;
    p.members = (p.members || []).map((m: any) => ({ ...m, person: byId.get(String(m.memberId)) || null }));
  }

  // Teams ride along on every project payload (name, key, member ids).
  await hydrateProjectTeams(projects);
}

/**
 * Validate a `teams` input — [{ teamId, key? }] or a bare [teamId] — against the
 * workspace, producing the project.teams[] entries to store. `takenKeys` holds
 * keys already used on the project so a new team can't collide with them.
 * A missing key is derived from the team's name.
 */
async function buildTeamEntries(
  workspaceId: any, input: any, takenKeys: Set<string>, existingTeamIds: Set<string>,
): Promise<
  | { ok: true; entries: any[]; teamDocs: any[] }
  | { ok: false; status: number; message: string }
> {
  const list: any[] = Array.isArray(input) ? input : [];
  const wanted = list
    .map((t) => (typeof t === 'string' ? { teamId: t } : t))
    .filter((t) => t && t.teamId && !existingTeamIds.has(String(t.teamId)));

  const seen = new Set<string>();
  const unique = wanted.filter((t) => (seen.has(String(t.teamId)) ? false : (seen.add(String(t.teamId)), true)));
  if (!unique.length) return { ok: true, entries: [], teamDocs: [] };

  const docs = await loadWorkspaceTeams(workspaceId, unique.map((t) => t.teamId));
  const byId = new Map(docs.map((d: any) => [String(d._id), d]));
  const keys = new Set(takenKeys);
  const entries: any[] = [];
  const teamDocs: any[] = [];

  // Explicit keys first so an auto-derived key never steals one the caller asked for.
  for (const t of unique) {
    if (!byId.has(String(t.teamId))) return { ok: false, status: 404, message: 'One of those teams was not found in this workspace' };
    if (t.key) {
      const k = String(t.key).trim().toUpperCase();
      if (!TEAM_KEY_PATTERN.test(k)) {
        return { ok: false, status: 400, message: 'A team key must be 2–6 characters, starting with a letter, A–Z and 0–9 only' };
      }
      if (keys.has(k)) return { ok: false, status: 409, message: `Team key "${k}" is already used on this project` };
      keys.add(k);
    }
  }
  for (const t of unique) {
    const doc = byId.get(String(t.teamId));
    const key = t.key ? String(t.key).trim().toUpperCase() : deriveTeamKey(doc.name, keys);
    keys.add(key);
    entries.push({ teamId: doc._id, key, taskSeq: 0, addedAt: new Date() });
    teamDocs.push(doc);
  }
  return { ok: true, entries, teamDocs };
}

/** TeamMember ids of the given teams that are not yet on the project. */
function newMemberEntriesFromTeams(teamDocs: any[], alreadyOn: Set<string>): any[] {
  const out: any[] = [];
  for (const t of teamDocs) {
    for (const m of t.members || []) {
      const id = String(m);
      if (alreadyOn.has(id)) continue;
      alreadyOn.add(id);
      out.push({ memberId: m, memberModel: 'TeamMember', projectRole: 'member', addedAt: new Date() });
    }
  }
  return out;
}

/**
 * Derived, never stored. `overdue` = past due and not finished; `at_risk` =
 * due within 7 days and not finished.
 */
function computeHealth(p: any): 'on_track' | 'at_risk' | 'overdue' {
  const finished = p.status === 'completed' || p.status === 'cancelled';
  if (finished || !p.dueDate) return 'on_track';
  // Due dates are calendar days (stored as UTC midnight): overdue means due
  // before TODAY in IST. Comparing with "now" flagged a project due today as
  // overdue from 05:30 IST.
  const todayStart = startOfISTDay(new Date()).getTime();
  const due = new Date(p.dueDate).getTime();
  if (due < todayStart) return 'overdue';
  if (due - todayStart <= 7 * 24 * 60 * 60 * 1000) return 'at_risk';
  return 'on_track';
}

/**
 * What the caller may do — lets the UI hide buttons without a second call.
 * `admin` is isOwnerOrAdmin(req): an Admin-level member can change every
 * project (canWriteProject agrees), so they are "owner" here too — reporting
 * their membership role, or "viewer" when not a member, hid buttons they're
 * entitled to.
 */
function myRoleFor(req: Request, p: any, admin: boolean): 'owner' | 'manager' | 'member' | 'viewer' {
  if ((req as any).accountType !== 'member') return 'owner';
  if (admin) return 'owner';
  const userId = String((req as any).userId);
  if (String(p.ownerId) === userId) return 'manager';
  const entry = (p.members || []).find((m: any) => String(m.memberId) === userId);
  return (entry?.projectRole as any) || 'viewer';
}

/**
 * Put every matching task of a project into `column`, keeping the denormalised
 * statusCategory and the done-column side effects right: entering a done
 * column stamps completedAt and zeroes the remaining estimate; leaving one
 * clears completedAt. Returns how many tasks changed and the parents whose
 * subtask counters need refreshing.
 */
async function applyColumnToTasks(
  projectId: any,
  match: Record<string, any>,
  column: { key: string; category: string },
): Promise<{ count: number; parentIds: any[] }> {
  const base = { projectId, isDeleted: false, ...match };
  const parentIds = await Task.distinct('parentTaskId', { ...base, parentTaskId: { $ne: null } });
  const movedIds = await Task.distinct('_id', base);
  let count = 0;
  if (column.category === 'done') {
    const entering = await Task.updateMany(
      { ...base, statusCategory: { $ne: 'done' } },
      { status: column.key, statusCategory: 'done', completedAt: new Date(), remainingEstimate: 0 },
    );
    const already = await Task.updateMany({ ...base, statusCategory: 'done' }, { status: column.key });
    count = entering.modifiedCount + already.modifiedCount;
  } else {
    const r = await Task.updateMany(base, { status: column.key, statusCategory: column.category, completedAt: null });
    count = r.modifiedCount;
  }
  // Tasks that changed column may now start, or have to stop, their automatic timer.
  await syncAutoTimers(movedIds);
  return { count, parentIds };
}

function handleQuotaError(res: Response, err: any): boolean {
  if (err instanceof QuotaExceededError) {
    res.status(403).json({ message: err.message, code: err.code, ...err.details });
    return true;
  }
  return false;
}

function parseCsv(value: any): string[] | null {
  if (value === undefined || value === null || value === '') return null;
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

function parseBool(value: any): boolean | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'true'  || value === true)  return true;
  if (value === 'false' || value === false) return false;
  return null;
}

/** Resolve an `me` sentinel to the caller's id. */
function resolveMe(req: Request, value: any): any {
  return value === 'me' ? (req as any).userId : value;
}

// ─── CREATE ─────────────────────────────────────────────────────────────────

export async function createProject(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    if (!workspaceId) { res.status(401).json({ message: 'Unauthorized' }); return; }

    const {
      name, key, description, template, status, priority,
      clientId, sourceDealId, ownerId, ownerModel, members,
      visibility, billing, settings, startDate, dueDate, tags, customFields,
      defaultAssigneeId, defaultAssigneeModel, taskStatuses, teams, teamIds,
    } = req.body ?? {};

    if (!name || !String(name).trim()) {
      res.status(400).json({ message: 'name is required' });
      return;
    }

    // Teams (Tech / SEO / Marketing...). Validated before the quota check and
    // any write, like the columns, so a bad team never leaves a half-made project.
    const teamBuild = await buildTeamEntries(workspaceId, teams ?? teamIds, new Set(), new Set());
    if (!teamBuild.ok) { res.status(teamBuild.status).json({ message: teamBuild.message }); return; }

    const tpl: ProjectTemplate = isProjectTemplate(template) ? template : 'standard';

    // Columns and their order come from the project-setup popup when the user
    // defined them there; otherwise the template's defaults are seeded.
    // Validated BEFORE the quota check and any writes, so a malformed board
    // never burns a project slot or leaves a half-made project behind.
    let columns = seedStatusesFor(tpl);
    if (taskStatuses !== undefined) {
      const normalized = normalizeTaskStatuses(taskStatuses);
      if (!normalized.ok) { res.status(normalized.status).json({ message: normalized.message }); return; }
      columns = normalized.value;
    }

    await assertProjectQuota(workspaceId);

    // Key: explicit, or auto-suggested from the name.
    let projectKey: string;
    if (key) {
      projectKey = String(key).trim().toUpperCase();
      if (!KEY_PATTERN.test(projectKey)) {
        res.status(400).json({ message: 'key must be 2–8 characters, starting with a letter, A–Z and 0–9 only' });
        return;
      }
      const clash = await Project.findOne({ workspaceId, key: projectKey, isDeleted: false }).select('_id').lean();
      if (clash) { res.status(409).json({ message: `Project key "${projectKey}" is already in use` }); return; }
    } else {
      projectKey = await suggestKey(workspaceId, name);
    }

    if (status && !PROJECT_STATUSES.includes(status)) {
      res.status(400).json({ message: `status must be one of: ${PROJECT_STATUSES.join(', ')}` }); return;
    }
    if (priority && !PROJECT_PRIORITIES.includes(priority)) {
      res.status(400).json({ message: `priority must be one of: ${PROJECT_PRIORITIES.join(', ')}` }); return;
    }
    if (visibility && !PROJECT_VISIBILITIES.includes(visibility)) {
      res.status(400).json({ message: `visibility must be one of: ${PROJECT_VISIBILITIES.join(', ')}` }); return;
    }

    if (clientId) {
      const client = await Client.findOne({ _id: clientId, workspaceId, isDeleted: false }).select('_id').lean();
      if (!client) { res.status(404).json({ message: 'Client not found in this workspace' }); return; }
    }

    const actor = currentActor(req);
    const owner = ownerId
      ? await resolvePerson(workspaceId, ownerId, ownerModel)
      : { id: actor.id, model: actor.model };
    if (!owner) { res.status(400).json({ message: 'ownerId does not resolve to a person in this workspace' }); return; }

    // Members: de-duplicated, and the owner is always one of them so that
    // "projects I'm on" never mysteriously omits the project you manage.
    const memberEntries: any[] = [];
    const seen = new Set<string>([String(owner.id)]);
    memberEntries.push({ memberId: owner.id, memberModel: owner.model, projectRole: 'manager', addedAt: new Date() });

    // Someone who sets up a project for another owner stays on it as a manager.
    // Otherwise a project left at "Only project members" would vanish from the
    // creator the moment it is created.
    if (String(owner.id) !== String(actor.id)) {
      seen.add(String(actor.id));
      memberEntries.push({ memberId: actor.id, memberModel: actor.model, projectRole: 'manager', addedAt: new Date() });
    }

    for (const m of Array.isArray(members) ? members : []) {
      const resolved = await resolvePerson(workspaceId, m?.memberId, m?.memberModel);
      if (!resolved || seen.has(String(resolved.id))) continue;
      const role = PROJECT_ROLES.includes(m?.projectRole) ? m.projectRole : 'member';
      seen.add(String(resolved.id));
      memberEntries.push({ memberId: resolved.id, memberModel: resolved.model, projectRole: role, addedAt: new Date() });
    }

    // Everyone on a chosen team joins the project, so they can be assigned work
    // and log time without a second step.
    memberEntries.push(...newMemberEntriesFromTeams(teamBuild.teamDocs, seen));

    let defaultAssignee: any = null;
    if (defaultAssigneeId) {
      defaultAssignee = await resolvePerson(workspaceId, defaultAssigneeId, defaultAssigneeModel);
    }

    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    const seededSettings = seedSettingsFor(tpl);
    const mergedSettings = { ...seededSettings };
    if (settings && typeof settings === 'object') {
      for (const k of Object.keys(seededSettings) as (keyof typeof seededSettings)[]) {
        if (typeof settings[k] === 'boolean') mergedSettings[k] = settings[k];
      }
    }

    const project = await Project.create({
      workspaceId,
      name: String(name).trim(),
      key: projectKey,
      description,
      template: tpl,
      settings: mergedSettings,
      status:   status   || 'planning',
      priority: priority || 'medium',
      clientId:     clientId     || null,
      sourceDealId: sourceDealId || null,
      ownerId:    owner.id,
      ownerModel: owner.model,
      members: memberEntries,
      teams: teamBuild.entries,
      defaultAssigneeId:    defaultAssignee?.id    || null,
      defaultAssigneeModel: defaultAssignee?.model || null,
      startDate: startDate || null,
      dueDate:   dueDate   || null,
      taskStatuses: columns,
      billing: {
        billable:       !!billing?.billable,
        model:          BILLING_MODELS.includes(billing?.model) ? billing.model : 'none',
        amount:         billing?.amount ?? null,
        estimatedHours: billing?.estimatedHours ?? null,
      },
      visibility: visibility || 'workspace',
      tags: Array.isArray(tags) ? tags : [],
      customFields: Array.isArray(customFields) ? customFields : [],
      lastActivityAt: now,
      activity: [{
        at: now,
        text: `Project created from the ${tpl === 'it' ? 'IT' : 'Standard'} template with ${columns.length} board column${columns.length === 1 ? '' : 's'}${taskStatuses ? ' (custom)' : ''} on ${fmtDateTime(now)}`,
        actor: actorName,
        type: 'created',
      }],
    });

    // Notify everyone added at creation, except whoever did the adding.
    const recipientIds = memberEntries.map((m) => String(m.memberId)).filter((id) => id !== String(actor.id));
    if (recipientIds.length) {
      await createActivityNotification({
        workspaceId,
        actorId: String(actor.id),
        baseRecipientIds: recipientIds,
        module: 'project',
        entityId: String(project._id),
        event: 'project_member_added',
        title: 'Added to a project',
        message: `${actorName} added you to "${project.name}"`,
        link: `/dashboard/projects?openId=${project._id}`,
      });
    }

    const out = project.toObject();
    await hydratePeople([out]);
    res.status(201).json({ project: { ...out, health: computeHealth(out), myRole: myRoleFor(req, out, await isOwnerOrAdmin(req)) } });
  } catch (err: any) {
    if (handleQuotaError(res, err)) return;
    sendErrorResponse(res, err, '[projects/create]');
  }
}

// ─── LIST ───────────────────────────────────────────────────────────────────

export async function listProjects(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    if (!workspaceId) { res.status(401).json({ message: 'Unauthorized' }); return; }

    const filter = await getProjectAccessFilter(req, workspaceId);

    // Archived hidden unless asked for. 'all' includes both.
    const archived = String(req.query.archived ?? 'false');
    if (archived === 'true')       filter.isArchived = true;
    else if (archived !== 'all')   filter.isArchived = false;

    const status = parseCsv(req.query.status);
    if (status) {
      const bad = status.filter((s) => !PROJECT_STATUSES.includes(s as any));
      if (bad.length) { res.status(400).json({ message: `Invalid status: ${bad.join(', ')}` }); return; }
      filter.status = { $in: status };
    }

    const priority = parseCsv(req.query.priority);
    if (priority) {
      const bad = priority.filter((p) => !PROJECT_PRIORITIES.includes(p as any));
      if (bad.length) { res.status(400).json({ message: `Invalid priority: ${bad.join(', ')}` }); return; }
      filter.priority = { $in: priority };
    }

    if (req.query.template) {
      if (!isProjectTemplate(req.query.template)) {
        res.status(400).json({ message: 'template must be "standard" or "it"' }); return;
      }
      filter.template = req.query.template;
    }

    if (req.query.clientId) filter.clientId = req.query.clientId;

    const ownerId = resolveMe(req, req.query.ownerId);
    if (ownerId) filter.ownerId = ownerId;

    const memberId = resolveMe(req, req.query.memberId);
    if (memberId) filter['members.memberId'] = memberId;

    const billable = parseBool(req.query.billable);
    if (billable !== null) filter['billing.billable'] = billable;

    const tags = parseCsv(req.query.tags);
    if (tags) filter.tags = String(req.query.tagsMatch) === 'all' ? { $all: tags } : { $in: tags };

    const dueRange: Record<string, Date> = {};
    if (req.query.dueFrom) dueRange.$gte = new Date(`${req.query.dueFrom}T00:00:00.000Z`);
    if (req.query.dueTo)   dueRange.$lte = new Date(`${req.query.dueTo}T23:59:59.999Z`);
    if (Object.keys(dueRange).length) filter.dueDate = dueRange;

    const startRange: Record<string, Date> = {};
    if (req.query.startFrom) startRange.$gte = new Date(`${req.query.startFrom}T00:00:00.000Z`);
    if (req.query.startTo)   startRange.$lte = new Date(`${req.query.startTo}T23:59:59.999Z`);
    if (Object.keys(startRange).length) filter.startDate = startRange;

    if (req.query.q) {
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const search = [{ name: rx }, { key: rx }, { description: rx }];
      // Compose with the visibility $or rather than overwriting it — a bare
      // `filter.$or = search` here would silently hand a non-admin member
      // every project in the workspace.
      if (filter.$or) {
        filter.$and = [...(filter.$and || []), { $or: filter.$or }, { $or: search }];
        delete filter.$or;
      } else {
        filter.$or = search;
      }
    }

    const SORTABLE = ['name', 'createdAt', 'updatedAt', 'dueDate', 'priority', 'progress', 'lastActivityAt'];
    const sortParam = String(req.query.sort || '-updatedAt');
    const sort: Record<string, 1 | -1> = {};
    for (const part of sortParam.split(',').map((s) => s.trim()).filter(Boolean)) {
      const desc = part.startsWith('-');
      const field = desc ? part.slice(1) : part;
      if (SORTABLE.includes(field)) sort[field] = desc ? -1 : 1;
    }
    if (!Object.keys(sort).length) sort.updatedAt = -1;

    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '25'), 10) || 25));

    const [rows, total] = await Promise.all([
      Project.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
      Project.countDocuments(filter),
    ]);

    await hydratePeople(rows);

    // `health` is derived, so it can't be a Mongo filter — applied after the
    // query. That means it narrows the returned page rather than the total,
    // which is the honest trade for not storing a field that goes stale
    // every midnight. Documented rather than hidden.
    const healthFilter = parseCsv(req.query.health);
    const admin = await isOwnerOrAdmin(req);
    let projects = rows.map((p: any) => ({ ...p, health: computeHealth(p), myRole: myRoleFor(req, p, admin) }));
    if (healthFilter) projects = projects.filter((p: any) => healthFilter.includes(p.health));

    res.json({
      projects,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit) || 1,
      ...(healthFilter ? { note: 'health is derived and filtered after pagination; total reflects the unfiltered query' } : {}),
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/list]');
  }
}

// ─── GET ONE ────────────────────────────────────────────────────────────────

export async function getProject(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter = await getProjectAccessFilter(req, workspaceId);
    const project = await Project.findOne({ ...filter, _id: req.params.id }).lean();
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    await hydratePeople([project]);

    const milestones = await Milestone.find({ projectId: project._id, isDeleted: false })
      .sort({ dueDate: 1 }).lean();

    let client = null;
    if ((project as any).clientId) {
      client = await Client.findById((project as any).clientId).select('companyName status').lean();
    }

    res.json({
      project: {
        ...project,
        health: computeHealth(project),
        myRole: myRoleFor(req, project, await isOwnerOrAdmin(req)),
        client,
        milestones,
      },
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/get]');
  }
}

// ─── UPDATE ─────────────────────────────────────────────────────────────────

const EDITABLE_FIELDS = [
  'name', 'description', 'priority', 'startDate', 'dueDate',
  'clientId', 'tags', 'customFields', 'visibility', 'billing',
] as const;

export async function updateProject(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }
    if (project.isArchived) {
      res.status(422).json({ message: 'This project is archived. Unarchive it before editing.' }); return;
    }

    // `key` is immutable — task keys (WEB-142) already reference it, and
    // changing it would orphan every link, comment reference and bookmark.
    if (req.body?.key && String(req.body.key).toUpperCase() !== project.key) {
      res.status(422).json({ message: 'Project key cannot be changed after creation' }); return;
    }

    // Optimistic locking: the client sends back the updatedAt it last read.
    // Without this, two people editing a description means the second save
    // silently destroys the first.
    if (req.body?.expectedUpdatedAt) {
      const expected = new Date(req.body.expectedUpdatedAt).getTime();
      if (expected !== project.updatedAt.getTime()) {
        res.status(409).json({
          message: 'This project was changed by someone else while you were editing.',
          code: 'STALE_WRITE',
          currentUpdatedAt: project.updatedAt,
        });
        return;
      }
    }

    if (req.body?.priority && !PROJECT_PRIORITIES.includes(req.body.priority)) {
      res.status(400).json({ message: `priority must be one of: ${PROJECT_PRIORITIES.join(', ')}` }); return;
    }
    if (req.body?.visibility && !PROJECT_VISIBILITIES.includes(req.body.visibility)) {
      res.status(400).json({ message: `visibility must be one of: ${PROJECT_VISIBILITIES.join(', ')}` }); return;
    }
    if (req.body?.clientId) {
      const client = await Client.findOne({ _id: req.body.clientId, workspaceId, isDeleted: false }).select('_id').lean();
      if (!client) { res.status(404).json({ message: 'Client not found in this workspace' }); return; }
    }

    const changed: string[] = [];
    for (const field of EDITABLE_FIELDS) {
      if (!(field in (req.body ?? {}))) continue;
      const next = req.body[field];
      const prev = (project as any)[field];
      if (JSON.stringify(prev) === JSON.stringify(next)) continue;
      (project as any)[field] = next;
      changed.push(field);
    }

    if (req.body?.defaultAssigneeId !== undefined) {
      const resolved = req.body.defaultAssigneeId
        ? await resolvePerson(workspaceId, req.body.defaultAssigneeId, req.body.defaultAssigneeModel)
        : null;
      project.defaultAssigneeId    = (resolved?.id as any)    ?? null;
      project.defaultAssigneeModel = (resolved?.model as any) ?? null;
      changed.push('defaultAssignee');
    }

    if (!changed.length) {
      const out = project.toObject();
      await hydratePeople([out]);
      res.json({ project: { ...out, health: computeHealth(out), myRole: myRoleFor(req, out, await isOwnerOrAdmin(req)) }, changed: [] });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    pushActivity(project, {
      text: `Updated ${changed.join(', ')} on ${fmtDateTime(new Date())}`,
      actor: actorName,
      type: 'updated',
    });

    // The version check above and this write must be ONE operation, or two
    // saves landing together both pass the check. $where makes the save
    // conditional on updatedAt being unchanged since this request read it.
    if (req.body?.expectedUpdatedAt) (project as any).$where = { updatedAt: new Date(project.updatedAt) };
    try {
      await project.save();
    } catch (e: any) {
      if (e?.name !== 'DocumentNotFoundError') throw e;
      const fresh = await Project.findById(project._id).select('updatedAt').lean();
      res.status(409).json({
        message: 'This project was changed by someone else while you were editing.',
        code: 'STALE_WRITE',
        currentUpdatedAt: fresh?.updatedAt ?? null,
      });
      return;
    }

    const out = project.toObject();
    await hydratePeople([out]);
    res.json({ project: { ...out, health: computeHealth(out), myRole: myRoleFor(req, out, await isOwnerOrAdmin(req)) }, changed });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/update]');
  }
}

// ─── STATUS ─────────────────────────────────────────────────────────────────

export async function updateProjectStatus(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { status } = req.body ?? {};
    if (!PROJECT_STATUSES.includes(status)) {
      res.status(400).json({ message: `status must be one of: ${PROJECT_STATUSES.join(', ')}` }); return;
    }

    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const previous = project.status;
    if (previous === status) { res.json({ project: project.toObject() }); return; }

    project.status = status;
    if (status === 'completed') project.actualEndDate = new Date();
    else if (previous === 'completed') project.actualEndDate = null;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    pushActivity(project, {
      text: `Status changed from ${previous} to ${status} on ${fmtDateTime(new Date())}`,
      actor: actorName,
      type: 'status_changed',
    });

    await project.save();
    res.json({ project: project.toObject() });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/status]');
  }
}

// ─── SETTINGS (feature toggles) ─────────────────────────────────────────────

export async function updateProjectSettings(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can change settings' }); return;
    }

    const keys = [
      'enableSprints', 'enableGantt', 'enableTimeTracking',
      'enableStoryPoints', 'enableDependencies', 'requireTimeApproval', 'enforceWipLimit',
    ] as const;

    const changed: string[] = [];
    for (const k of keys) {
      if (typeof req.body?.[k] !== 'boolean') continue;
      if (project.settings[k] === req.body[k]) continue;
      project.settings[k] = req.body[k];
      changed.push(k);
    }

    if (changed.length) {
      const actor = currentActor(req);
      pushActivity(project, {
        text: `Project settings changed: ${changed.join(', ')} on ${fmtDateTime(new Date())}`,
        actor: await resolveActorName(actor.id, actor.model),
        type: 'settings_changed',
      });
      await project.save();
    }

    res.json({ settings: project.settings, changed });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/settings]');
  }
}

// ─── BOARD CONFIG ───────────────────────────────────────────────────────────

export async function updateBoardConfig(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    const { defaultSwimlane, cardFields, quickFilters } = req.body ?? {};
    if (defaultSwimlane !== undefined && !SWIMLANES.includes(defaultSwimlane)) {
      res.status(400).json({ message: `defaultSwimlane must be one of: ${SWIMLANES.join(', ')}` }); return;
    }

    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can change the board config' }); return;
    }

    if (defaultSwimlane !== undefined) project.boardConfig.defaultSwimlane = defaultSwimlane;
    if (Array.isArray(cardFields))   project.boardConfig.cardFields = cardFields;
    if (Array.isArray(quickFilters)) project.boardConfig.quickFilters = quickFilters;

    await project.save();
    res.json({ boardConfig: project.boardConfig });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/boardConfig]');
  }
}

// ─── BOARD COLUMNS ──────────────────────────────────────────────────────────

/**
 * Replaces the whole column set — add, rename, recolour, reorder and delete in
 * one call, because the board settings UI edits them as a list.
 *
 * Deleting a column that still holds tasks needs `moveTasksTo` (422
 * COLUMN_NOT_EMPTY without it); those tasks move there, with the done-column
 * side effects of a drag. A column that keeps its key but changes category
 * re-syncs the tasks in it the same way.
 */
export async function updateTaskStatuses(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    // Cheap body validation first — no reason to spend a DB round trip
    // discovering the payload was malformed.
    const { statuses, moveTasksTo } = req.body ?? {};
    if (!Array.isArray(statuses) || !statuses.length) {
      res.status(400).json({ message: 'statuses must be a non-empty array' }); return;
    }

    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can change board columns' }); return;
    }

    // Same normaliser the create-project popup uses, so a board can never be
    // valid on one path and invalid on the other.
    const result = normalizeTaskStatuses(statuses);
    if (!result.ok) { res.status(result.status).json({ message: result.message }); return; }
    const normalized = result.value;
    const seenKeys = new Set(normalized.map((s) => s.key));

    const previous = new Map<string, any>(project.taskStatuses.map((s: any) => [s.key, { key: s.key, category: s.category }]));
    const removedKeys = project.taskStatuses.map((s) => s.key).filter((k) => !seenKeys.has(k));
    if (removedKeys.length && moveTasksTo && !seenKeys.has(String(moveTasksTo))) {
      res.status(400).json({ message: `moveTasksTo "${moveTasksTo}" is not one of the submitted columns` }); return;
    }

    // Tasks in a removed column would vanish from the board, so they must go
    // somewhere explicit. Checked before anything is written.
    const stranded = removedKeys.length
      ? await Task.countDocuments({ projectId: project._id, isDeleted: false, status: { $in: removedKeys } })
      : 0;
    if (stranded && !moveTasksTo) {
      res.status(422).json({
        message: `${stranded} task${stranded === 1 ? ' is' : 's are'} still in ${removedKeys.join(', ')}. Send moveTasksTo with the column they should move to.`,
        code: 'COLUMN_NOT_EMPTY',
        removedKeys,
        tasksInRemovedColumns: stranded,
      });
      return;
    }

    project.taskStatuses = normalized as any;

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Board columns updated on ${fmtDateTime(new Date())}${removedKeys.length ? ` (removed: ${removedKeys.join(', ')})` : ''}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'columns_changed',
    });

    await project.save();

    const parents = new Set<string>();
    // 1. Tasks from removed columns → moveTasksTo.
    let tasksMigrated = 0;
    if (stranded) {
      const target = normalized.find((s) => s.key === String(moveTasksTo))!;
      const r = await applyColumnToTasks(project._id, { status: { $in: removedKeys } }, target);
      tasksMigrated = r.count;
      r.parentIds.forEach((id) => parents.add(String(id)));
    }
    // 2. A column that kept its key but changed category (e.g. "QA" from
    //    in_progress to done): every task in it carries the old category, and
    //    progress, "is it finished" and reports all read that field (§1.2).
    let tasksRecategorised = 0;
    for (const s of normalized) {
      const old = previous.get(s.key);
      if (!old || old.category === s.category) continue;
      const r = await applyColumnToTasks(project._id, { status: s.key }, s);
      tasksRecategorised += r.count;
      r.parentIds.forEach((id) => parents.add(String(id)));
    }
    if (tasksMigrated || tasksRecategorised) {
      for (const id of parents) await refreshSubtaskCounters(id);
      await refreshProjectProgress(project._id);
    }

    res.json({
      taskStatuses: project.taskStatuses,
      removedKeys,
      tasksMigrated,
      tasksRecategorised,
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/statuses]');
  }
}

// ─── MEMBERS ────────────────────────────────────────────────────────────────

export async function addProjectMembers(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can add members' }); return;
    }

    const incoming = Array.isArray(req.body?.members)
      ? req.body.members
      : (req.body?.memberId ? [req.body] : []);
    if (!incoming.length) { res.status(400).json({ message: 'members[] or memberId is required' }); return; }

    const existing = new Set(project.members.map((m) => String(m.memberId)));
    const added: any[] = [];

    for (const m of incoming) {
      const resolved = await resolvePerson(workspaceId, m?.memberId, m?.memberModel);
      if (!resolved) continue;
      if (existing.has(String(resolved.id))) continue;
      const role = PROJECT_ROLES.includes(m?.projectRole) ? m.projectRole : 'member';
      existing.add(String(resolved.id));
      const entry = { memberId: resolved.id, memberModel: resolved.model, projectRole: role, addedAt: new Date() };
      project.members.push(entry as any);
      added.push(entry);
    }

    if (!added.length) {
      res.status(422).json({ message: 'No new members to add — all were already on the project or could not be resolved' });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    pushActivity(project, {
      text: `${added.length} member${added.length === 1 ? '' : 's'} added on ${fmtDateTime(new Date())}`,
      actor: actorName,
      type: 'member_added',
    });

    await project.save();

    await createActivityNotification({
      workspaceId,
      actorId: String(actor.id),
      baseRecipientIds: added.map((a) => String(a.memberId)),
      module: 'project',
      entityId: String(project._id),
      event: 'project_member_added',
      title: 'Added to a project',
      message: `${actorName} added you to "${project.name}"`,
      link: `/dashboard/projects?openId=${project._id}`,
    });

    const out = project.toObject();
    await hydratePeople([out]);
    res.status(201).json({ members: out.members, added: added.length });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/addMembers]');
  }
}

export async function updateProjectMember(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { projectRole } = req.body ?? {};
    if (!PROJECT_ROLES.includes(projectRole)) {
      res.status(400).json({ message: `projectRole must be one of: ${PROJECT_ROLES.join(', ')}` }); return;
    }

    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can change member roles' }); return;
    }

    const entry = project.members.find((m) => String(m.memberId) === String(req.params.memberId));
    if (!entry) { res.status(404).json({ message: 'That person is not a member of this project' }); return; }

    // The project owner must keep manage rights, or a project can be left
    // with nobody able to administer it.
    if (String(project.ownerId) === String(req.params.memberId) && projectRole !== 'manager') {
      res.status(422).json({ message: 'The project owner must remain a manager. Transfer ownership first.' });
      return;
    }

    entry.projectRole = projectRole;

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Member role changed to ${projectRole} on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'member_updated',
    });

    await project.save();

    const out = project.toObject();
    await hydratePeople([out]);
    res.json({ members: out.members });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/updateMember]');
  }
}

export async function removeProjectMember(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can remove members' }); return;
    }

    const memberId = String(req.params.memberId);

    if (String(project.ownerId) === memberId) {
      res.status(422).json({ message: 'The project owner cannot be removed. Transfer ownership first.' });
      return;
    }

    const before = project.members.length;
    project.members = project.members.filter((m) => String(m.memberId) !== memberId) as any;
    if (project.members.length === before) {
      res.status(404).json({ message: 'That person is not a member of this project' }); return;
    }

    // Their open tasks go to `reassignTo` when given — someone still on the
    // project (or its owner). Validated before anything is written.
    const reassignRaw = req.body?.reassignTo ?? req.query?.reassignTo;
    let reassignTarget: { id: any; model: string } | null = null;
    if (reassignRaw) {
      const rid = String(reassignRaw);
      const stays = project.members.find((m) => String(m.memberId) === rid);
      if (stays) reassignTarget = { id: stays.memberId, model: stays.memberModel };
      else if (String(project.ownerId) === rid) reassignTarget = { id: project.ownerId, model: project.ownerModel };
      else {
        res.status(422).json({ message: 'reassignTo must be someone who is still on this project' });
        return;
      }
    }

    if (project.defaultAssigneeId && String(project.defaultAssigneeId) === memberId) {
      project.defaultAssigneeId = null;
      project.defaultAssigneeModel = null;
    }

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Member removed on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'member_removed',
    });

    await project.save();

    const openTasks: Record<string, any> = { projectId: project._id, isDeleted: false, assigneeId: memberId, statusCategory: { $ne: 'done' } };
    const reassignIds = reassignTarget ? await Task.distinct('_id', openTasks) : [];
    const tasksReassigned = reassignTarget
      ? (await Task.updateMany(openTasks, { assigneeId: reassignTarget.id, assigneeModel: reassignTarget.model })).modifiedCount
      : 0;
    await syncAutoTimers(reassignIds);   // their running clocks move to the new assignee
    const openTasksLeft = reassignTarget ? 0 : await Task.countDocuments(openTasks);
    res.json({
      members: project.members,
      tasksReassigned,
      openTasksLeft,
      note: openTasksLeft
        ? `${openTasksLeft} open task${openTasksLeft === 1 ? ' is' : 's are'} still assigned to them. Send reassignTo to hand ${openTasksLeft === 1 ? 'it' : 'them'} to someone on the project.`
        : undefined,
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/removeMember]');
  }
}

// ─── TEAMS ──────────────────────────────────────────────────────────────────

/**
 * Add one or more teams to a project. Each gets its own task-key prefix
 * (CWD-TECH-1) and counter, and its members join the project. Idempotent per
 * team — one already on the project is skipped, not an error.
 */
export async function addProjectTeams(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can add teams' }); return;
    }

    const body = req.body ?? {};
    const incoming = Array.isArray(body.teams) ? body.teams : (body.teamId ? [body] : (Array.isArray(body.teamIds) ? body.teamIds : []));
    if (!incoming.length) { res.status(400).json({ message: 'teams[] or teamId is required' }); return; }

    const taken = new Set((project.teams || []).map((t: any) => t.key));
    const onProject = new Set((project.teams || []).map((t: any) => String(t.teamId)));
    const built = await buildTeamEntries(workspaceId, incoming, taken, onProject);
    if (!built.ok) { res.status(built.status).json({ message: built.message }); return; }
    if (!built.entries.length) {
      res.status(422).json({ message: 'Those teams are already on this project' }); return;
    }

    const memberIds = new Set(project.members.map((m) => String(m.memberId)));
    const newMembers = newMemberEntriesFromTeams(built.teamDocs, memberIds);

    project.teams.push(...(built.entries as any));
    project.members.push(...(newMembers as any));

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    for (let i = 0; i < built.entries.length; i++) {
      pushActivity(project, {
        text: `Team ${built.teamDocs[i].name} (${project.key}-${built.entries[i].key}) added on ${fmtDateTime(new Date())}`,
        actor: actorName, type: 'team_added',
      });
    }
    await project.save();

    if (newMembers.length) {
      await createActivityNotification({
        workspaceId, actorId: String(actor.id),
        baseRecipientIds: newMembers.map((m) => String(m.memberId)),
        module: 'project', entityId: String(project._id),
        event: 'project_member_added',
        title: 'Added to a project',
        message: `${actorName} added you to \"${project.name}\"`,
        link: `/dashboard/projects?openId=${project._id}`,
      });
    }

    const out = project.toObject();
    await hydratePeople([out]);
    res.status(201).json({ teams: out.teams, members: out.members, added: built.entries.length, membersAdded: newMembers.length });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/addTeams]');
  }
}

/** Change a team's key — only while it has no tasks, because task keys already embed it. */
export async function updateProjectTeam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can change a team' }); return;
    }
    const entry: any = project.teams.find((t: any) => String(t.teamId) === String(req.params.teamId));
    if (!entry) { res.status(404).json({ message: 'That team is not on this project' }); return; }

    const key = String(req.body?.key ?? '').trim().toUpperCase();
    if (!TEAM_KEY_PATTERN.test(key)) {
      res.status(400).json({ message: 'A team key must be 2–6 characters, starting with a letter, A–Z and 0–9 only' }); return;
    }
    if (key !== entry.key) {
      if (project.teams.some((t: any) => t.key === key)) { res.status(409).json({ message: `Team key \"${key}\" is already used on this project` }); return; }
      if (entry.taskSeq > 0) {
        res.status(422).json({ message: 'This team already has tasks, so its key cannot change — their keys (and every shared link) already contain it', code: 'TEAM_KEY_LOCKED' }); return;
      }
      entry.key = key;
      await project.save();
    }
    const out = project.toObject();
    await hydratePeople([out]);
    res.json({ teams: out.teams });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/updateTeam]');
  }
}

/**
 * Take a team off a project. Refused while it still has live tasks or sprints —
 * silently orphaning CWD-TECH-* tasks would leave keys that point at nothing.
 * The team's people stay on the project; remove them separately if needed.
 */
export async function removeProjectTeam(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can remove a team' }); return;
    }
    const idx = project.teams.findIndex((t: any) => String(t.teamId) === String(req.params.teamId));
    if (idx === -1) { res.status(404).json({ message: 'That team is not on this project' }); return; }

    const [tasks, sprints] = await Promise.all([
      Task.countDocuments({ workspaceId, projectId: project._id, teamId: req.params.teamId, isDeleted: false }),
      Sprint.countDocuments({ workspaceId, projectId: project._id, teamId: req.params.teamId, isDeleted: false }),
    ]);
    if (tasks || sprints) {
      res.status(409).json({
        message: `This team still has ${tasks} task${tasks === 1 ? '' : 's'} and ${sprints} sprint${sprints === 1 ? '' : 's'} on the project. Move or delete them first.`,
        code: 'TEAM_HAS_WORK', tasks, sprints,
      });
      return;
    }

    const removed: any = project.teams[idx];
    project.teams.splice(idx, 1);
    const actor = currentActor(req);
    pushActivity(project, {
      text: `Team ${removed.key} removed on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model), type: 'team_removed',
    });
    await project.save();

    const out = project.toObject();
    await hydratePeople([out]);
    res.json({ teams: out.teams });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/removeTeam]');
  }
}

// ─── ARCHIVE / RESTORE / DELETE ─────────────────────────────────────────────

export async function archiveProject(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const archived = req.body?.archived;
    if (typeof archived !== 'boolean') {
      res.status(400).json({ message: 'archived must be true or false' }); return;
    }

    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'manage'))) {
      res.status(403).json({ message: 'Only a project manager or workspace admin can archive a project' }); return;
    }

    project.isArchived = archived;
    project.archivedAt = archived ? new Date() : null;

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Project ${archived ? 'archived' : 'unarchived'} on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: archived ? 'archived' : 'unarchived',
    });

    await project.save();
    res.json({
      project: project.toObject(),
      // Said explicitly because it surprises people: archiving does not free
      // a project slot on a capped plan.
      note: archived ? 'Archived projects still count toward your plan’s project limit.' : undefined,
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/archive]');
  }
}

export async function deleteProject(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const deletedAt = new Date();
    project.isDeleted = true;
    project.deletedAt = deletedAt;

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Project deleted on ${fmtDateTime(deletedAt)}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'deleted',
    });

    await project.save();
    // Milestones AND tasks go to the trash with it, stamped with the same
    // instant, so restore brings back exactly these — not things deleted on
    // their own earlier. Leaving tasks live kept them in My Tasks, the nav
    // badge and the plan's task cap, opening to "Task not found".
    await Milestone.updateMany({ projectId: project._id, isDeleted: false }, { isDeleted: true, deletedAt });
    const trashed = await Task.updateMany({ projectId: project._id, isDeleted: false }, { isDeleted: true, deletedAt });

    res.json({ message: 'Project moved to trash', projectId: project._id, tasksTrashed: trashed.modifiedCount, restorableUntil: null });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/delete]');
  }
}

/**
 * Soft delete with no restore path is just delete with extra storage. This is
 * the other half.
 */
export async function restoreProject(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: true });
    if (!project) { res.status(404).json({ message: 'No deleted project with that id' }); return; }

    // The key index is partial on isDeleted:false, so a new project may have
    // claimed this key while this one sat in the trash. Fail loudly instead of
    // hitting a duplicate-key error the caller can't interpret.
    const clash = await Project.findOne({ workspaceId, key: project.key, isDeleted: false }).select('_id name').lean();
    if (clash) {
      res.status(409).json({
        message: `Project key "${project.key}" has been taken by another project since this one was deleted. Rename that project first.`,
        conflictingProjectId: clash._id,
      });
      return;
    }

    const trashedAt = project.deletedAt ? new Date(project.deletedAt) : null;
    project.isDeleted = false;
    project.deletedAt = null;

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Project restored from trash on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'restored',
    });

    await project.save();

    // Bring back only what went to the trash WITH the project. The minute of
    // slack covers projects deleted before tasks and milestones shared the
    // project's exact timestamp.
    let tasksRestored = 0;
    if (trashedAt) {
      const withProject = { projectId: project._id, isDeleted: true, deletedAt: { $gte: trashedAt, $lte: new Date(trashedAt.getTime() + 60_000) } };
      await Milestone.updateMany(withProject, { isDeleted: false, deletedAt: null });
      tasksRestored = (await Task.updateMany(withProject, { isDeleted: false, deletedAt: null })).modifiedCount;
    }

    res.json({ project: project.toObject(), tasksRestored });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/restore]');
  }
}

export async function listTrashedProjects(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const projects = await Project.find({ workspaceId, isDeleted: true })
      .select('name key status deletedAt ownerId ownerModel')
      .sort({ deletedAt: -1 })
      .limit(200)
      .lean();
    res.json({ projects, total: projects.length });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/trash]');
  }
}

// ─── ACTIVITY ───────────────────────────────────────────────────────────────

export async function listProjectActivity(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter = await getProjectAccessFilter(req, workspaceId);
    const project = await Project.findOne({ ...filter, _id: req.params.id }).select('activity').lean();
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    let activity = (project as any).activity || [];

    const types = parseCsv(req.query.type);
    if (types) activity = activity.filter((a: any) => types.includes(a.type));

    if (req.query.from) {
      const from = new Date(`${req.query.from}T00:00:00.000Z`).getTime();
      activity = activity.filter((a: any) => new Date(a.at).getTime() >= from);
    }
    if (req.query.to) {
      const to = new Date(`${req.query.to}T23:59:59.999Z`).getTime();
      activity = activity.filter((a: any) => new Date(a.at).getTime() <= to);
    }
    if (req.query.actor) {
      const rx = new RegExp(String(req.query.actor).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      activity = activity.filter((a: any) => rx.test(a.actor || ''));
    }

    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10)  || 1);
    const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
    const total = activity.length;

    res.json({
      activity: activity.slice((page - 1) * limit, page * limit),
      total, page, limit, pages: Math.ceil(total / limit) || 1,
    });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/activity/list]');
  }
}

export async function addProjectActivity(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { text, type } = req.body ?? {};
    if (!text || !String(text).trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const actor = currentActor(req);
    pushActivity(project, {
      text: String(text).trim(),
      actor: await resolveActorName(actor.id, actor.model),
      type: type || 'note',
    });

    await project.save();
    res.status(201).json({ activity: project.activity.slice(0, 20) });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/activity/add]');
  }
}

// ─── MILESTONES ─────────────────────────────────────────────────────────────

export async function listMilestones(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const filter = await getProjectAccessFilter(req, workspaceId);
    const project = await Project.findOne({ ...filter, _id: req.params.id }).select('_id').lean();
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }

    const q: Record<string, any> = { projectId: project._id, isDeleted: false };
    const status = parseCsv(req.query.status);
    if (status) q.status = { $in: status };

    const milestones = await Milestone.find(q).sort({ dueDate: 1, order: 1 }).lean();
    res.json({ milestones, total: milestones.length });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/milestones/list]');
  }
}

export async function createMilestone(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { name, description, dueDate, order } = req.body ?? {};
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }
    if (!dueDate) { res.status(400).json({ message: 'dueDate is required' }); return; }

    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const milestone = await Milestone.create({
      workspaceId,
      projectId: project._id,
      name: String(name).trim(),
      description,
      dueDate: new Date(dueDate),
      order: Number.isInteger(order) ? order : 0,
    });

    const actor = currentActor(req);
    pushActivity(project, {
      text: `Milestone "${milestone.name}" added on ${fmtDateTime(new Date())}`,
      actor: await resolveActorName(actor.id, actor.model),
      type: 'milestone_added',
    });
    await project.save();

    res.status(201).json({ milestone });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/milestones/create]');
  }
}

export async function updateMilestone(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const milestone = await Milestone.findOne({
      _id: req.params.milestoneId, projectId: project._id, isDeleted: false,
    });
    if (!milestone) { res.status(404).json({ message: 'Milestone not found' }); return; }

    const { name, description, dueDate, status, order } = req.body ?? {};

    if (status !== undefined) {
      if (!MILESTONE_STATUSES.includes(status)) {
        res.status(400).json({ message: `status must be one of: ${MILESTONE_STATUSES.join(', ')}` }); return;
      }
      milestone.status = status;
      milestone.reachedAt = status === 'reached' ? new Date() : null;
    }
    if (name !== undefined)        milestone.name = String(name).trim();
    if (description !== undefined) milestone.description = description;
    if (dueDate !== undefined)     milestone.dueDate = new Date(dueDate);
    if (Number.isInteger(order))   milestone.order = order;

    await milestone.save();
    res.json({ milestone });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/milestones/update]');
  }
}

export async function deleteMilestone(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const project = await Project.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
    if (!project) { res.status(404).json({ message: 'Project not found' }); return; }
    if (!(await canWriteProject(req, project, 'member'))) {
      res.status(403).json({ message: 'You do not have write access to this project' }); return;
    }

    const milestone = await Milestone.findOne({
      _id: req.params.milestoneId, projectId: project._id, isDeleted: false,
    });
    if (!milestone) { res.status(404).json({ message: 'Milestone not found' }); return; }

    milestone.isDeleted = true;
    milestone.deletedAt = new Date();
    await milestone.save();

    res.json({ message: 'Milestone deleted', milestoneId: milestone._id });
  } catch (err: any) {
    sendErrorResponse(res, err, '[projects/milestones/delete]');
  }
}