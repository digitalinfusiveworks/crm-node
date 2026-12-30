import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import { listViews, createView, updateView, deleteView, setDefaultView } from '../controllers/views';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Saved Views
 *   description: >
 *     A stored filter set per person — "my open bugs", "QA queue this sprint".
 *     One "Save view" button on the board, backlog, list and My Tasks filter
 *     bars, one dropdown listing what is saved. Filters are stored as the
 *     QUERY GRAMMAR (assigneeId "me", sprintId "active"), never as resolved
 *     values, so a shared view follows whoever opens it and whichever sprint
 *     is running. A screen is (scope, projectId); names are unique per person
 *     per screen and each person can keep 50 views per screen.
 *
 * components:
 *   schemas:
 *     SavedView:
 *       type: object
 *       properties:
 *         _id:       { type: string }
 *         name:      { type: string, maxLength: 60 }
 *         scope:     { type: string, enum: [board, backlog, list, gantt, my_tasks] }
 *         projectId: { type: string, nullable: true, description: null for my_tasks views }
 *         filters:
 *           type: object
 *           additionalProperties: { type: string }
 *           description: >
 *             The same query-param object GET /api/tasks takes, values as
 *             strings in the API grammar (CSV for several values). A board
 *             view stores the task type as `type`; the board call sends it as
 *             `taskType`.
 *           example: { type: bug, assigneeId: me, statusCategory: "todo,in_progress" }
 *         sort:      { type: string, nullable: true, example: "-priority,dueDate" }
 *         groupBy:   { type: string, nullable: true }
 *         columns:   { type: array, items: { type: string } }
 *         isShared:  { type: boolean }
 *         order:     { type: number }
 *         isOwn:     { type: boolean, description: You saved it (you can rename it) }
 *         isDefault: { type: boolean, description: Opens on this screen for YOU — already resolved for the caller }
 *         canEdit:   { type: boolean, description: You may update or delete it (your own, or a shared view on a project you manage). Module permissions still apply. }
 *         owner:
 *           type: object
 *           properties: { _id: { type: string }, name: { type: string, nullable: true } }
 *         createdAt: { type: string, format: date-time }
 *         updatedAt: { type: string, format: date-time }
 *     SavedViewInput:
 *       type: object
 *       properties:
 *         name:      { type: string, maxLength: 60, description: Unique per person per screen (case-insensitive) }
 *         filters:
 *           type: object
 *           description: >
 *             The filter state the screen already holds. projectId, page,
 *             limit, cursor, sort, groupBy and limitPerGroup are stripped.
 *             Unknown keys are dropped (and listed in ignoredFilters); an
 *             invalid value for a known key is a 400 naming the key. Gantt
 *             views also keep includeCompleted; My Tasks views keep
 *             includeArchivedProjects and drop assigneeId.
 *         sort:
 *           type: string
 *           description: >
 *             Up to 3 comma-separated fields, each optionally prefixed with
 *             "-": order, dueDate, priority, createdAt, updatedAt, title, key,
 *             storyPoints, estimateHours, loggedHours, completedAt. An unknown
 *             field is a 400.
 *         groupBy:
 *           type: string
 *           description: >
 *             Depends on the screen — list: status | assignee | priority | type
 *             | sprint; board (its swimlanes): assignee | priority | epic |
 *             story; backlog: epic. Gantt and My Tasks views take none.
 *         columns:
 *           type: array
 *           items:
 *             type: string
 *             enum: [key, title, status, type, priority, assignee, reporter, project, sprint, epic, milestone, labels, dueDate, startDate, estimateHours, remainingEstimate, loggedHours, storyPoints, subtasks, attachments, comments, isBlocked, createdAt, updatedAt, completedAt]
 *         isShared:  { type: boolean, description: Put it in the project's shared list. Needs project write access; My Tasks views can't be shared (422). }
 *         isDefault: { type: boolean, description: Open this view on this screen — for you only }
 *         order:     { type: number }
 */

/**
 * @swagger
 * /api/views:
 *   get:
 *     summary: Saved views for one screen
 *     description: >
 *       Call ONCE when a board, backlog, list or My Tasks screen mounts,
 *       before fetching tasks. Returns your own views and the project's
 *       shared ones in one list, sorted by `order`. If one comes back with
 *       isDefault true (also given as defaultViewId), apply its filters
 *       instead of showing the unfiltered screen.
 *     tags: [Saved Views]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: projectId
 *         schema: { type: string }
 *         description: Omit for My Tasks views (cross-project by design).
 *       - in: query
 *         name: scope
 *         schema: { type: string, enum: [board, backlog, list, gantt, my_tasks] }
 *         description: The screen you are on. Omit to get every scope of the project (or My Tasks without a projectId).
 *     responses:
 *       200:
 *         description: Views
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 views: { type: array, items: { $ref: '#/components/schemas/SavedView' } }
 *                 total: { type: integer }
 *                 defaultViewId: { type: string, nullable: true, description: Only when one scope was asked for }
 *       400: { description: Invalid scope or projectId, or projectId given with scope my_tasks }
 *       404: { description: Project not found or not visible }
 *   post:
 *     summary: Save a view
 *     description: >
 *       The "Save view" button. Send the filter state the screen is already
 *       holding — don't resolve "me" or "active" first.
 *     tags: [Saved Views]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             allOf:
 *               - $ref: '#/components/schemas/SavedViewInput'
 *               - type: object
 *                 required: [name, scope]
 *                 properties:
 *                   scope:     { type: string, enum: [board, backlog, list, gantt, my_tasks] }
 *                   projectId: { type: string, description: Required for every scope except my_tasks, which must omit it }
 *     responses:
 *       201:
 *         description: Saved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 view: { $ref: '#/components/schemas/SavedView' }
 *                 ignoredFilters: { type: array, items: { type: string }, description: Unknown filter keys that were dropped }
 *       400: { description: Invalid name, scope, filter value (message names the key), sort field, groupBy or column }
 *       403: { description: isShared without project write access }
 *       404: { description: Project not found }
 *       409: { description: "VIEW_NAME_TAKEN — you already have a view with that name on this screen. The body carries viewId: offer to overwrite it with PUT." }
 *       422: { description: "VIEW_LIMIT_REACHED (50 views per person per screen), or isShared on a My Tasks view" }
 */
router.get('/',  requireAuth, requirePermission('tasks', 'read'),  listViews);
router.post('/', requireAuth, requirePermission('tasks', 'write'), createView);

/**
 * @swagger
 * /api/views/{viewId}:
 *   put:
 *     summary: Update a view
 *     description: >
 *       "Update view with current filters", rename, share, reorder. Send only
 *       what changed. Personal views are owner-only; a SHARED view can also be
 *       edited by the project's managers. scope and projectId can't change
 *       (422) — save as a new view instead. Un-sharing drops the view off
 *       everyone else's screen, including anyone who had it as their default.
 *     tags: [Saved Views]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: viewId, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/SavedViewInput' }
 *     responses:
 *       200:
 *         description: Updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 view: { $ref: '#/components/schemas/SavedView' }
 *                 changed: { type: array, items: { type: string } }
 *                 ignoredFilters: { type: array, items: { type: string } }
 *       400: { description: Invalid value }
 *       403: { description: Not yours to change, or sharing without project write access }
 *       404: { description: View not found (another person's personal view is reported as not found) }
 *       409: { description: VIEW_NAME_TAKEN — the owner already has a view with that name on this screen }
 *       422: { description: Tried to change scope or projectId, or to share a My Tasks view }
 *   delete:
 *     summary: Delete a view
 *     description: Soft delete. The name is free again immediately. Anyone who had it as their default goes back to the unfiltered screen.
 *     tags: [Saved Views]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: viewId, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Deleted }
 *       403: { description: Not yours to delete }
 *       404: { description: View not found }
 */
router.put('/:viewId',    requireAuth, requirePermission('tasks', 'update'), updateView);
router.delete('/:viewId', requireAuth, requirePermission('tasks', 'delete'), deleteView);

/**
 * @swagger
 * /api/views/{viewId}/default:
 *   patch:
 *     summary: Open this view by default on its screen
 *     description: >
 *       Defaults are PER PERSON: anyone who can see a shared view can make it
 *       their own default without changing anything for anybody else.
 *       Setting one replaces the caller's previous default for the same
 *       screen — no need to clear it first.
 *     tags: [Saved Views]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: viewId, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               isDefault: { type: boolean, default: true, description: false clears it, back to the unfiltered screen }
 *     responses:
 *       200:
 *         description: Done
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 viewId: { type: string }
 *                 scope: { type: string }
 *                 projectId: { type: string, nullable: true }
 *                 isDefault: { type: boolean }
 *                 previousDefaultViewId: { type: string, nullable: true }
 *       404: { description: View not found }
 */
router.patch('/:viewId/default', requireAuth, requirePermission('tasks', 'update'), setDefaultView);

export default router;
