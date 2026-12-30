import { Router } from 'express';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';
import {
  createProject, listProjects, getProject, updateProject,
  updateProjectStatus, updateProjectSettings, updateBoardConfig, updateTaskStatuses,
  addProjectMembers, updateProjectMember, removeProjectMember,
  addProjectTeams, updateProjectTeam, removeProjectTeam,
  archiveProject, deleteProject, restoreProject, listTrashedProjects,
  listProjectActivity, addProjectActivity,
  listMilestones, createMilestone, updateMilestone, deleteMilestone,
} from '../controllers/projects';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Projects
 *   description: >
 *     Project workspaces — the container for tasks, sprints, time logs and
 *     files. One data model serves both presets: `standard` (non-IT teams) and
 *     `it` (sprints, Gantt, story points). The template only SEEDS the board
 *     columns and feature toggles at creation; afterwards the project's own
 *     `settings` and `taskStatuses` are the source of truth, so a Standard
 *     project can enable a Gantt chart at any time with no migration.
 *
 *     Visibility deliberately differs from Leads/Deals: those use the
 *     reporting-chain filter, projects use membership plus a `workspace`
 *     default, because project work is collaborative rather than owned.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     TaskStatus:
 *       type: object
 *       description: A board column. `category` is the stable machine-readable layer under the customer-renameable `label` — every report and progress calculation reads category, never label.
 *       properties:
 *         key:      { type: string, example: in_review }
 *         label:    { type: string, example: In Review }
 *         color:    { type: string, example: "#A855F7" }
 *         order:    { type: integer, example: 3 }
 *         category: { type: string, enum: [todo, in_progress, done] }
 *         wipLimit:
 *           type: integer
 *           nullable: true
 *           description: Soft by default — the column warns but the move succeeds. Set project settings.enforceWipLimit to make it a hard 422.
 *     ProjectMember:
 *       type: object
 *       properties:
 *         memberId:    { type: string }
 *         memberModel: { type: string, enum: [User, TeamMember] }
 *         projectRole: { type: string, enum: [manager, member, viewer] }
 *         addedAt:     { type: string, format: date-time }
 *         person:
 *           type: object
 *           description: Hydrated on read so the frontend never needs a second call for a name.
 *     ProjectActivity:
 *       type: object
 *       properties:
 *         at:    { type: string, format: date-time }
 *         text:  { type: string, example: "Status changed from planning to active on 19 Sep 2026, 11:04" }
 *         actor: { type: string }
 *         type:
 *           type: string
 *           description: Free-form label (created, updated, status_changed, member_added, milestone_added, ...). Not a fixed enum — Tasks, Sprints and Invoices will log their own types here without a schema change.
 *     Project:
 *       type: object
 *       properties:
 *         _id:         { type: string }
 *         workspaceId: { type: string }
 *         name:        { type: string, example: Website Revamp }
 *         key:
 *           type: string
 *           example: WEB
 *           description: Short code backing human-readable task keys (WEB-142). Immutable after creation.
 *         description: { type: string }
 *         template:    { type: string, enum: [standard, it] }
 *         settings:
 *           type: object
 *           properties:
 *             enableSprints:       { type: boolean }
 *             enableGantt:         { type: boolean }
 *             enableTimeTracking:  { type: boolean }
 *             enableStoryPoints:   { type: boolean }
 *             enableDependencies:  { type: boolean }
 *             requireTimeApproval: { type: boolean }
 *             enforceWipLimit:     { type: boolean }
 *         status:     { type: string, enum: [planning, active, on_hold, completed, cancelled] }
 *         priority:   { type: string, enum: [low, medium, high, urgent] }
 *         clientId:   { type: string, nullable: true }
 *         sourceDealId: { type: string, nullable: true }
 *         ownerId:    { type: string }
 *         ownerModel: { type: string, enum: [User, TeamMember] }
 *         members:    { type: array, items: { $ref: '#/components/schemas/ProjectMember' } }
 *         startDate:  { type: string, format: date-time, nullable: true }
 *         dueDate:    { type: string, format: date-time, nullable: true }
 *         taskStatuses: { type: array, items: { $ref: '#/components/schemas/TaskStatus' } }
 *         visibility:
 *           type: string
 *           enum: [workspace, members]
 *           description: Defaults to `workspace` — open by default, private by exception.
 *         progress:   { type: number, description: Cached % complete }
 *         taskSeq:    { type: integer, description: Counter backing the WEB-142 task keys }
 *         health:
 *           type: string
 *           enum: [on_track, at_risk, overdue]
 *           description: Derived at read time, never stored — overdue = past dueDate and unfinished; at_risk = due within 7 days.
 *         myRole:
 *           type: string
 *           enum: [owner, manager, member, viewer]
 *           description: What the calling user may do, so the UI can hide buttons without a second call.
 *         isArchived: { type: boolean }
 *         activity:   { type: array, items: { $ref: '#/components/schemas/ProjectActivity' } }
 *     Milestone:
 *       type: object
 *       properties:
 *         _id:         { type: string }
 *         projectId:   { type: string }
 *         name:        { type: string, example: Client demo }
 *         description: { type: string }
 *         dueDate:     { type: string, format: date-time }
 *         status:      { type: string, enum: [upcoming, reached, missed] }
 *         reachedAt:   { type: string, format: date-time, nullable: true }
 */

/**
 * @swagger
 * /api/projects:
 *   post:
 *     summary: Create a project
 *     description: >
 *       Seeds board columns and feature toggles from the chosen template.
 *       The caller becomes the owner unless `ownerId` is given, and the owner
 *       is always added to `members` as a manager. If `key` is omitted one is
 *       suggested from the name (Website Revamp → WR). Runs the project quota
 *       check — archived projects count toward the cap.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:     { type: string, example: Website Revamp }
 *               key:      { type: string, example: WEB, description: "2–8 chars, starts with a letter. Auto-suggested if omitted." }
 *               description: { type: string }
 *               template: { type: string, enum: [standard, it], default: standard }
 *               status:   { type: string, enum: [planning, active, on_hold, completed, cancelled] }
 *               priority: { type: string, enum: [low, medium, high, urgent] }
 *               clientId: { type: string }
 *               sourceDealId: { type: string }
 *               ownerId:  { type: string }
 *               ownerModel: { type: string, enum: [User, TeamMember] }
 *               members:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     memberId:    { type: string }
 *                     memberModel: { type: string, enum: [User, TeamMember] }
 *                     projectRole: { type: string, enum: [manager, member, viewer] }
 *               visibility: { type: string, enum: [workspace, members], default: workspace }
 *               startDate:  { type: string, format: date }
 *               dueDate:    { type: string, format: date }
 *               billing:
 *                 type: object
 *                 properties:
 *                   billable:       { type: boolean }
 *                   model:          { type: string, enum: [none, fixed, hourly, retainer] }
 *                   amount:         { type: number }
 *                   estimatedHours: { type: number }
 *               settings:
 *                 type: object
 *                 description: Overrides individual template-seeded toggles.
 *               taskStatuses:
 *                 type: array
 *                 description: >
 *                   Board columns from the project-setup popup. ORDER COMES FROM
 *                   THE ARRAY POSITION — the drag order in the popup is the
 *                   order, so two columns can't claim the same slot. `key` is
 *                   derived from `label` when omitted, so the popup only has to
 *                   ask for a name and a category. Omit the whole array to seed
 *                   the template's default columns instead. At least one column
 *                   must be category `todo` and one `done`, max 20 columns.
 *                   Validated BEFORE the project is created, so a malformed
 *                   board never burns a project slot.
 *                 items:
 *                   type: object
 *                   required: [label, category]
 *                   properties:
 *                     label:    { type: string, example: Awaiting Client Sign-off }
 *                     category: { type: string, enum: [todo, in_progress, done] }
 *                     color:    { type: string, example: "#A855F7" }
 *                     wipLimit: { type: integer, nullable: true }
 *               tags: { type: array, items: { type: string } }
 *     responses:
 *       201: { description: Created }
 *       400: { description: Validation error }
 *       403: { description: No write permission, or plan project limit reached (code PROJECT_LIMIT_REACHED) }
 *       409: { description: Project key already in use }
 *   get:
 *     summary: List projects
 *     description: >
 *       Scoped by `getProjectAccessFilter` — the workspace owner and
 *       Admin-accessLevel members see everything; other members see projects
 *       they belong to plus any project left at the default `workspace`
 *       visibility. Archived projects are excluded unless asked for.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status,    schema: { type: string }, description: "CSV. planning,active,on_hold,completed,cancelled" }
 *       - { in: query, name: priority,  schema: { type: string }, description: "CSV. low,medium,high,urgent" }
 *       - { in: query, name: template,  schema: { type: string, enum: [standard, it] } }
 *       - { in: query, name: clientId,  schema: { type: string }, description: Powers the Projects tab on a client record }
 *       - { in: query, name: ownerId,   schema: { type: string }, description: "ObjectId or the sentinel `me`" }
 *       - { in: query, name: memberId,  schema: { type: string }, description: "ObjectId or `me` — 'projects I'm on'" }
 *       - { in: query, name: billable,  schema: { type: boolean } }
 *       - { in: query, name: archived,  schema: { type: string, enum: ['true','false','all'], default: 'false' } }
 *       - { in: query, name: dueFrom,   schema: { type: string, format: date }, description: Inclusive }
 *       - { in: query, name: dueTo,     schema: { type: string, format: date }, description: Inclusive }
 *       - { in: query, name: startFrom, schema: { type: string, format: date } }
 *       - { in: query, name: startTo,   schema: { type: string, format: date } }
 *       - { in: query, name: health,    schema: { type: string }, description: "CSV of on_track,at_risk,overdue. Derived, so it filters the returned page rather than the total — the response says so." }
 *       - { in: query, name: tags,      schema: { type: string }, description: CSV; ORs by default }
 *       - { in: query, name: tagsMatch, schema: { type: string, enum: [any, all] } }
  *       - { in: query, name: q,         schema: { type: string }, description: "Substring on name, key, description" }

 *       - { in: query, name: sort,      schema: { type: string, default: '-updatedAt' } }
 *       - { in: query, name: page,      schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit,     schema: { type: integer, default: 25, maximum: 200 } }
 *     responses:
 *       200: { description: Paginated project list }
 */
router.post('/', requireAuth, requirePermission('projects', 'write'), createProject);
router.get('/',  requireAuth, requirePermission('projects', 'read'),  listProjects);

/**
 * @swagger
 * /api/projects/trash:
 *   get:
 *     summary: List soft-deleted projects
 *     description: The recovery list behind POST /api/projects/{id}/restore.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Deleted projects, newest first }
 */
router.get('/trash', requireOwner, listTrashedProjects);

/**
 * @swagger
 * /api/projects/{id}:
 *   get:
 *     summary: Get one project
 *     description: Header data — details, hydrated members, board columns, settings, milestones, linked client, plus derived `health` and `myRole`.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Project }
 *       404: { description: Not found, or not visible to this caller }
 *   put:
 *     summary: Update project details
 *     description: >
 *       `key` is immutable (422) — task keys already reference it. Pass
 *       `expectedUpdatedAt` (the value you last read) for optimistic locking:
 *       if someone else has saved since, you get a 409 with the current
 *       timestamp instead of silently overwriting their edit.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               priority: { type: string, enum: [low, medium, high, urgent] }
 *               startDate: { type: string, format: date, nullable: true }
 *               dueDate: { type: string, format: date, nullable: true }
 *               clientId: { type: string, nullable: true }
 *               visibility: { type: string, enum: [workspace, members] }
 *               billing: { type: object }
 *               tags: { type: array, items: { type: string } }
 *               defaultAssigneeId: { type: string, nullable: true }
 *               expectedUpdatedAt: { type: string, format: date-time, description: Optimistic-lock token — the updatedAt you last read }
 *     responses:
 *       200: { description: Updated, with a `changed` array of field names }
 *       409: { description: "Stale write — someone else saved first (code STALE_WRITE)" }
 *       422: { description: Key change attempted, or project is archived }
 *   delete:
 *     summary: Soft-delete a project
 *     description: Moves the project and its milestones to trash. Recoverable via POST /{id}/restore.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Moved to trash }
 */
router.get('/:id',    requireAuth, requirePermission('projects', 'read'),   getProject);
router.put('/:id',    requireAuth, requirePermission('projects', 'update'), updateProject);
router.delete('/:id', requireOwner, deleteProject);

/**
 * @swagger
 * /api/projects/{id}/restore:
 *   post:
 *     summary: Restore a soft-deleted project
 *     description: >
 *       Fails with 409 if another project has claimed this one's key while it
 *       sat in the trash — the key index is partial on isDeleted, so this is a
 *       real collision rather than a hypothetical one.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Restored }
 *       409: { description: Key taken by another project since deletion }
 */
router.post('/:id/restore', requireOwner, restoreProject);

/**
 * @swagger
 * /api/projects/{id}/status:
 *   patch:
 *     summary: Change project status
 *     description: Moving to `completed` stamps actualEndDate; moving away from it clears the stamp.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [planning, active, on_hold, completed, cancelled] }
 *     responses:
 *       200: { description: Updated }
 */
router.patch('/:id/status', requireAuth, requirePermission('projects', 'update'), updateProjectStatus);

/**
 * @swagger
 * /api/projects/{id}/settings:
 *   patch:
 *     summary: Flip project feature toggles
 *     description: >
 *       Sprints, Gantt, time tracking, story points, dependencies, timesheet
 *       approval and WIP enforcement. These are the per-project source of
 *       truth — the template only seeded their initial values, so turning on
 *       a Gantt for a Standard project is one call and no migration.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               enableSprints:       { type: boolean }
 *               enableGantt:         { type: boolean }
 *               enableTimeTracking:  { type: boolean }
 *               enableStoryPoints:   { type: boolean }
 *               enableDependencies:  { type: boolean }
 *               requireTimeApproval: { type: boolean }
 *               enforceWipLimit:     { type: boolean }
 *     responses:
 *       200: { description: Settings, with a `changed` array }
 *       403: { description: Project-manager or admin access required }
 */
router.patch('/:id/settings', requireAuth, requirePermission('projects', 'update'), updateProjectSettings);

/**
 * @swagger
 * /api/projects/{id}/board-config:
 *   put:
 *     summary: Board presentation settings
 *     description: Default swimlane, which fields show on a card, saved quick filters.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               defaultSwimlane: { type: string, enum: [none, assignee, epic, story, priority] }
 *               cardFields:      { type: array, items: { type: string } }
 *               quickFilters:    { type: array, items: { type: object } }
 *     responses:
 *       200: { description: Board config }
 */
router.put('/:id/board-config', requireAuth, requirePermission('projects', 'update'), updateBoardConfig);

/**
 * @swagger
 * /api/projects/{id}/statuses:
 *   put:
 *     summary: Replace the board columns
 *     description: >
 *       Add, rename, recolour, reorder and delete in one call, because the
 *       board settings UI edits them as a list. Uses the SAME normaliser as
 *       project creation, so a board can never be valid on one path and
 *       invalid on the other: order comes from array position, `key` is
 *       derived from `label` when omitted, and at least one column must be
 *       category `todo` and one `done`.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [statuses]
 *             properties:
 *               statuses:
 *                 type: array
 *                 items: { $ref: '#/components/schemas/TaskStatus' }
 *               moveTasksTo:
 *                 type: string
 *                 description: >
 *                   Column key to move tasks into when their column is removed.
 *                   Required whenever a removed column still holds tasks.
 *     responses:
 *       200:
 *         description: >
 *           Updated columns, with `removedKeys`, `tasksMigrated` (moved out of
 *           removed columns) and `tasksRecategorised` (tasks in a column whose
 *           category changed — their stored category, completedAt and
 *           remaining estimate are re-synced).
 *       422: { description: "Missing a todo or done column, or code COLUMN_NOT_EMPTY — a removed column still has tasks and no moveTasksTo was sent" }
 */
router.put('/:id/statuses', requireAuth, requirePermission('projects', 'update'), updateTaskStatuses);

/**
 * @swagger
 * /api/projects/{id}/archive:
 *   patch:
 *     summary: Archive or unarchive
 *     description: Archived projects are read-only and STILL COUNT toward the plan's project limit — the response says so, because it surprises people.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [archived]
 *             properties:
 *               archived: { type: boolean }
 *     responses:
 *       200: { description: Updated }
 */
router.patch('/:id/archive', requireAuth, requirePermission('projects', 'update'), archiveProject);

/**
 * @swagger
 * /api/projects/{id}/members:
 *   post:
 *     summary: Add members to a project
 *     description: Accepts one member or an array. Already-present people are skipped rather than duplicated. Each new member gets an activity notification.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               members:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     memberId:    { type: string }
 *                     memberModel: { type: string, enum: [User, TeamMember] }
 *                     projectRole: { type: string, enum: [manager, member, viewer] }
 *     responses:
 *       201: { description: Members added }
 *       422: { description: Nobody new to add }
 */
router.post('/:id/members', requireAuth, requirePermission('projects', 'update'), addProjectMembers);

/**
 * @swagger
 * /api/projects/{id}/members/{memberId}:
 *   put:
 *     summary: Change a member's project role
 *     description: The project owner must remain a manager — demoting them returns 422, so a project can never be left with nobody able to administer it.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [projectRole]
 *             properties:
 *               projectRole: { type: string, enum: [manager, member, viewer] }
 *     responses:
 *       200: { description: Updated }
 *       422: { description: Cannot demote the project owner }
 *   delete:
 *     summary: Remove a member from a project
 *     description: >
 *       The project owner cannot be removed (422) — transfer ownership first.
 *       With `reassignTo` (someone still on the project, or its owner) the
 *       member's open tasks on this project are handed to that person;
 *       without it they stay assigned and `openTasksLeft` says how many.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *       - { in: query, name: reassignTo, schema: { type: string }, description: Person to inherit the removed member's open tasks }
 *     responses:
 *       200: { description: "{ members, tasksReassigned, openTasksLeft, note? }" }
 *       422: { description: Cannot remove the project owner, or reassignTo is not on the project }
 */
router.put('/:id/members/:memberId',    requireAuth, requirePermission('projects', 'update'), updateProjectMember);

/**
 * @swagger
 * /api/projects/{id}/teams:
 *   post:
 *     summary: Add team(s) to a project
 *     description: Each team gets its own task-key prefix and counter (CWD-TECH-1, CWD-SEO-1). Its members join the project. `key` is derived from the team name when omitted.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               teams: { type: array, items: { type: object, properties: { teamId: { type: string }, key: { type: string, example: TECH } } } }
 *     responses:
 *       201: { description: Teams added }
 *       409: { description: Team key already used on this project }
 * /api/projects/{id}/teams/{teamId}:
 *   put:
 *     summary: Change a team's key (only while it has no tasks)
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Updated }
 *       422: { description: Team already has tasks (TEAM_KEY_LOCKED) }
 *   delete:
 *     summary: Remove a team from a project (refused while it has tasks or sprints)
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Removed }
 *       409: { description: Team still has work (TEAM_HAS_WORK) }
 */
router.post('/:id/teams',            requireAuth, requirePermission('projects', 'update'), addProjectTeams);
router.put('/:id/teams/:teamId',     requireAuth, requirePermission('projects', 'update'), updateProjectTeam);
router.delete('/:id/teams/:teamId',  requireAuth, requirePermission('projects', 'update'), removeProjectTeam);
router.delete('/:id/members/:memberId', requireAuth, requirePermission('projects', 'update'), removeProjectMember);

/**
 * @swagger
 * /api/projects/{id}/activity:
 *   get:
 *     summary: Project activity timeline
 *     description: The audit trail every mutating action writes to. Filterable and paginated.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: type,  schema: { type: string }, description: CSV of activity types }
 *       - { in: query, name: from,  schema: { type: string, format: date } }
 *       - { in: query, name: to,    schema: { type: string, format: date } }
 *       - { in: query, name: actor, schema: { type: string }, description: Substring match on actor name }
 *       - { in: query, name: page,  schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 200 } }
 *     responses:
 *       200: { description: Activity entries, newest first }
 *   post:
 *     summary: Add a manual note to the timeline
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [text]
 *             properties:
 *               text: { type: string }
 *               type: { type: string, default: note }
 *     responses:
 *       201: { description: Added }
 */
router.get('/:id/activity',  requireAuth, requirePermission('projects', 'read'),   listProjectActivity);
router.post('/:id/activity', requireAuth, requirePermission('projects', 'update'), addProjectActivity);

/**
 * @swagger
 * /api/projects/{id}/milestones:
 *   get:
 *     summary: List milestones
 *     description: Dated markers, available on BOTH presets — they give non-IT teams a timeline story without a Gantt.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string }, description: "CSV of upcoming,reached,missed" }
 *     responses:
 *       200: { description: Milestones, soonest first }
 *   post:
 *     summary: Create a milestone
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, dueDate]
 *             properties:
 *               name:        { type: string }
 *               description: { type: string }
 *               dueDate:     { type: string, format: date }
 *               order:       { type: integer }
 *     responses:
 *       201: { description: Created }
 */
router.get('/:id/milestones',  requireAuth, requirePermission('projects', 'read'),  listMilestones);
router.post('/:id/milestones', requireAuth, requirePermission('projects', 'write'), createMilestone);

/**
 * @swagger
 * /api/projects/{id}/milestones/{milestoneId}:
 *   put:
 *     summary: Update a milestone
 *     description: Setting status to `reached` stamps reachedAt; any other status clears it.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: milestoneId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:        { type: string }
 *               description: { type: string }
 *               dueDate:     { type: string, format: date }
 *               status:      { type: string, enum: [upcoming, reached, missed] }
 *               order:       { type: integer }
 *     responses:
 *       200: { description: Updated }
 *   delete:
 *     summary: Delete a milestone
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: milestoneId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Deleted }
 */
router.put('/:id/milestones/:milestoneId',    requireAuth, requirePermission('projects', 'update'), updateMilestone);
router.delete('/:id/milestones/:milestoneId', requireAuth, requirePermission('projects', 'delete'), deleteMilestone);

export default router;