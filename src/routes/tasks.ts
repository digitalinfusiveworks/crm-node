import { Router } from 'express';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';
import {
  listTasks, listMyTasks, myTaskSummary, createTask, bulkCreateTasks, getTask,
  updateTask, moveTaskStatus, moveTask, assignTask, scheduleTask, bulkUpdateTasks,
  createSubtask, changeTaskParent, moveTaskToProject, changeTaskTeam, cloneTask,
  listTaskLinks, createTaskLink, deleteTaskLink,
  addRelatedRecord, removeRelatedRecord,
  addChecklistItem, updateChecklistItem, deleteChecklistItem,
  addTaskActivity, deleteTask, restoreTask, listTrashedTasks,
} from '../controllers/tasks';
import { exportTasks } from '../controllers/exports';
import { taskUploadUrl, taskConfirmUpload, listTaskAttachments } from '../controllers/attachments';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Tasks
 *   description: >
 *     Tasks, subtasks and task links. `projectId` is REQUIRED on the list
 *     endpoint — every Task index leads with { workspaceId, projectId } so no
 *     query can degrade into an unbounded collection scan. The two legitimate
 *     cross-project paths are bounded by something else instead:
 *     GET /api/tasks/my (bounded by assignee) and GET /api/search?types=task
 *     (bounded by a required query string).
 *
 *     Hierarchy is three fixed levels enforced by `type`:
 *     epic → story/task/bug → subtask. No arbitrary nesting.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     Task:
 *       type: object
 *       properties:
 *         _id:       { type: string }
 *         projectId: { type: string }
 *         key:       { type: string, example: WEB-142, description: From project.key + an atomic $inc on project.taskSeq }
 *         previousKeys:
 *           type: array
 *           items: { type: string }
 *           description: Keys this task had before being moved between projects. Old keys still resolve, so shared links never break.
 *         title:       { type: string }
 *         description: { type: string }
 *         type:        { type: string, enum: [task, subtask, story, bug, epic] }
 *         status:      { type: string, description: A key from the project's taskStatuses }
 *         statusCategory: { type: string, enum: [todo, in_progress, done], description: Denormalised so reports never join }
 *         priority:    { type: string, enum: [lowest, low, medium, high, urgent] }
 *         assigneeId:  { type: string, nullable: true }
 *         reporterId:  { type: string }
 *         parentTaskId: { type: string, nullable: true }
 *         subtaskCount: { type: integer }
 *         subtasksDone: { type: integer }
 *         sprintId:    { type: string, nullable: true, description: null = backlog }
 *         order:       { type: string, description: Global-per-project LexoRank string. A column is a filter over this list, not its own ordering. }
 *         startDate:   { type: string, format: date-time, nullable: true }
 *         dueDate:     { type: string, format: date-time, nullable: true }
 *         completedAt: { type: string, format: date-time, nullable: true }
 *         estimateHours:     { type: number, nullable: true }
 *         remainingEstimate: { type: number, nullable: true, description: What's left. An hours burndown is dishonest without it. }
 *         storyPoints:       { type: number, nullable: true }
 *         loggedHours:       { type: number }
 *         labels:      { type: array, items: { type: string } }
 *         isBlocked:   { type: boolean }
 *         blockedReason: { type: string }
 *         relatedRecords:
 *           type: array
 *           description: Links to Lead / Deal / Client / SupportTicket — what makes this part of a CRM.
 *           items:
 *             type: object
 *             properties:
 *               module:   { type: string, enum: [lead, deal, client, supportTicket] }
 *               entityId: { type: string }
 */

/**
 * @swagger
 * /api/tasks:
 *   get:
 *     summary: List tasks (the workhorse — list view, board, search, export)
 *     description: >
 *       `projectId` is required, except in CRM-record mode: send `relatedModule` + `relatedEntityId` without a projectId to list that record's tasks across every project you can see (the Tasks tab on a Lead/Deal/Client/Ticket). Add `groupBy=status` for a board payload:
 *       pagination is then PER COLUMN (`limitPerGroup`), never global, because
 *       one page/limit across a whole board would let 200 cards in "Done" push
 *       "In Progress" off the first page entirely.
 *
 *       Filter grammar: different filters AND, multi-value within one filter
 *       ORs, unknown keys are ignored silently (so a stale frontend build never
 *       breaks a page), invalid values for a known key are a 400 naming the key.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: projectId, required: false, description: 'Required unless relatedModule + relatedEntityId are given', schema: { type: string } }
 *       - { in: query, name: status,         schema: { type: string }, description: CSV of the project's column keys }
 *       - { in: query, name: statusCategory, schema: { type: string }, description: "CSV of todo,in_progress,done — works across projects with different column names" }
 *       - { in: query, name: type,      schema: { type: string }, description: "CSV of task,subtask,story,bug,epic" }
 *       - { in: query, name: priority,  schema: { type: string }, description: "CSV of lowest,low,medium,high,urgent" }
 *       - { in: query, name: assigneeId, schema: { type: string }, description: "CSV of ids, or `me`, or `unassigned`" }
 *       - { in: query, name: reporterId, schema: { type: string }, description: "CSV of ids, or `me`" }
 *       - { in: query, name: sprintId,  schema: { type: string }, description: "id, `none` (backlog), or `active` (the current sprint — saves a lookup round trip)" }
 *       - { in: query, name: parentTaskId, schema: { type: string }, description: "id, or `none` for top-level only (the board's default)" }
 *       - { in: query, name: includeSubtasks, schema: { type: boolean } }
 *       - { in: query, name: epicId,    schema: { type: string }, description: Everything under this epic, including its children's subtasks }
 *       - { in: query, name: labels,    schema: { type: string }, description: CSV; ORs by default }
 *       - { in: query, name: labelsMatch, schema: { type: string, enum: [any, all] } }
 *       - { in: query, name: isBlocked, schema: { type: boolean } }
 *       - { in: query, name: hasEstimate, schema: { type: boolean }, description: Sprint-planning hygiene — what still needs pointing }
 *       - { in: query, name: hasSubtasks, schema: { type: boolean } }
 *       - { in: query, name: hasAttachments, schema: { type: boolean } }
 *       - { in: query, name: linkedTo,  schema: { type: string }, description: "Task id or key — anything on either side of a link" }
 *       - { in: query, name: linkType,  schema: { type: string }, description: "CSV of blocks,blocked_by,relates_to,duplicates,duplicated_by,causes,caused_by,clones,cloned_by" }
 *       - { in: query, name: hasLinks,  schema: { type: boolean } }
 *       - { in: query, name: relatedModule,   schema: { type: string, enum: [lead, deal, client, supportTicket] } }
 *       - { in: query, name: relatedEntityId, schema: { type: string } }
 *       - { in: query, name: dueFrom,   schema: { type: string, format: date } }
 *       - { in: query, name: dueTo,     schema: { type: string, format: date } }
 *       - { in: query, name: dueState,  schema: { type: string, enum: [overdue, today, tomorrow, this_week, next_week, no_date] }, description: "400 if combined with dueFrom/dueTo — two sources of truth for one field is a bug generator" }
 *       - { in: query, name: createdFrom, schema: { type: string, format: date } }
 *       - { in: query, name: createdTo,   schema: { type: string, format: date } }
 *       - { in: query, name: updatedFrom, schema: { type: string, format: date } }
 *       - { in: query, name: updatedTo,   schema: { type: string, format: date } }
 *       - { in: query, name: completedFrom, schema: { type: string, format: date } }
 *       - { in: query, name: completedTo,   schema: { type: string, format: date } }
 *       - { in: query, name: q,         schema: { type: string }, description: Substring on title, key, description and retired keys }
 *       - { in: query, name: groupBy,   schema: { type: string, enum: [status, assignee, priority, type, sprint] } }
 *       - { in: query, name: limitPerGroup, schema: { type: integer, default: 50, maximum: 200 }, description: Only valid with groupBy }
 *       - { in: query, name: sort,      schema: { type: string, default: order } }
 *       - { in: query, name: page,      schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit,     schema: { type: integer, default: 25, maximum: 200 } }
 *     responses:
 *       200: { description: Flat list, or a grouped board payload when groupBy is set }
 *       400: { description: projectId missing, or an invalid filter value }
 *   post:
 *     summary: Create a task
 *     description: >
 *       Accepts either an explicit body or a `quickAdd` string
 *       ("Fix login @ravi !high #bug tomorrow") whose parsed fields fill in
 *       anything not given explicitly. A subtask inherits its parent's sprint.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [projectId]
 *             properties:
 *               projectId: { type: string }
 *               title:     { type: string }
 *               quickAdd:  { type: string, example: "Fix login @ravi !high #bug tomorrow" }
 *               description: { type: string }
 *               type:      { type: string, enum: [task, subtask, story, bug, epic] }
 *               status:    { type: string }
 *               priority:  { type: string, enum: [lowest, low, medium, high, urgent] }
 *               assigneeId: { type: string }
 *               assigneeName: { type: string, description: Resolved by name, mirroring the Leads module }
 *               parentTaskId: { type: string }
 *               sprintId:  { type: string }
 *               startDate: { type: string, format: date }
 *               dueDate:   { type: string, format: date }
 *               estimateHours: { type: number }
 *               storyPoints:   { type: number }
 *               labels:    { type: array, items: { type: string } }
 *               beforeTaskId: { type: string, description: Neighbour for rank placement }
 *               afterTaskId:  { type: string }
 *     responses:
 *       201: { description: Created }
 *       403: { description: No write access, or active-task limit reached (code TASK_LIMIT_REACHED) }
 *       422: { description: Hierarchy rule violated }
 */
router.get('/',  requireAuth, requirePermission('tasks', 'read'),  listTasks);
router.post('/', requireAuth, requirePermission('tasks', 'write'), createTask);

/**
 * @swagger
 * /api/tasks/my:
 *   get:
 *     summary: My Tasks — the one cross-project list
 *     description: >
 *       Bounded by assignee = caller, so it needs no projectId and can't become
 *       an unbounded scan. Project visibility is deliberately ignored: if it's
 *       assigned to you, you see it. Pre-grouped into overdue / today /
 *       this_week / later / no_date.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: type,     schema: { type: string } }
 *       - { in: query, name: priority, schema: { type: string } }
 *       - { in: query, name: projectId, schema: { type: string }, description: Optional NARROWING filter here, not a requirement }
 *       - { in: query, name: includeArchivedProjects, schema: { type: boolean, default: false } }
 *     responses:
 *       200: { description: Grouped task buckets }
 */
router.get('/my', requireAuth, listMyTasks);

/**
 * @swagger
 * /api/tasks/my/summary:
 *   get:
 *     summary: Counts for the dashboard widget and nav badge
 *     description: Deliberately separate from /my so a badge never fetches full task bodies.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ open, overdue, dueToday, done }" }
 */
router.get('/my/summary', requireAuth, myTaskSummary);

/**
 * @swagger
 * /api/tasks/export:
 *   get:
 *     summary: Export the filtered task list as CSV
 *     description: >
 *       Takes EVERY filter from GET /api/tasks — both call the same
 *       `buildTaskFilter`, so the CSV can never drift from what was on screen
 *       when Export was clicked. `page`, `limit` and `groupBy` are ignored (an
 *       export is the whole filtered set); `sort` is honoured so row order
 *       matches the screen.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: projectId, required: true, schema: { type: string } }
 *       - { in: query, name: columns,   schema: { type: string }, description: CSV of field names, output in the order given }
 *       - { in: query, name: delimiter, schema: { type: string, default: ',' }, description: "';' for European Excel, '\\t' for tab" }
 *       - { in: query, name: dateFormat, schema: { type: string, enum: ['YYYY-MM-DD HH:mm', 'YYYY-MM-DD', iso] } }
 *     responses:
 *       200: { description: "text/csv stream, UTF-8 with BOM" }
 *       403: { description: Export not available on this plan }
 *       413: { description: Too many rows — narrow the filters }
 */
router.get('/export', requireAuth, requirePermission('tasks', 'read'), exportTasks);

/**
 * @swagger
 * /api/tasks/trash:
 *   get:
 *     summary: List soft-deleted tasks
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: projectId, schema: { type: string } }]
 *     responses:
 *       200: { description: Deleted tasks, newest first }
 */
router.get('/trash', requireAuth, requirePermission('tasks', 'read'), listTrashedTasks);

/**
 * @swagger
 * /api/tasks/bulk:
 *   patch:
 *     summary: Bulk update up to 200 tasks
 *     description: Returns per-id results rather than failing the whole batch on one bad id.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [taskIds, set]
 *             properties:
 *               taskIds: { type: array, items: { type: string } }
 *               set:
 *                 type: object
 *                 properties:
 *                   status:       { type: string }
 *                   priority:     { type: string }
 *                   assigneeId:   { type: string, nullable: true }
 *                   sprintId:     { type: string, nullable: true }
 *                   milestoneId:  { type: string, nullable: true }
 *                   addLabels:    { type: array, items: { type: string } }
 *                   removeLabels: { type: array, items: { type: string } }
 *     responses:
 *       200: { description: Per-id results }
 */
router.patch('/bulk', requireAuth, requirePermission('tasks', 'update'), bulkUpdateTasks);

/**
 * @swagger
 * /api/tasks/bulk-create:
 *   post:
 *     summary: Create many tasks from a newline-separated list
 *     description: >
 *       Quick-add parsing is applied per line. Planning sessions produce twenty
 *       tasks at once; creating them one modal at a time is where people give
 *       up and go back to a spreadsheet. One bad line doesn't lose the others.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [projectId]
 *             properties:
 *               projectId: { type: string }
 *               text:      { type: string, description: Newline-separated }
 *               lines:     { type: array, items: { type: string } }
 *               parentTaskId: { type: string }
 *               sprintId:  { type: string }
 *               status:    { type: string }
 *     responses:
 *       201: { description: "{ created, createdCount, failed }" }
 */
router.post('/bulk-create', requireAuth, requirePermission('tasks', 'write'), bulkCreateTasks);

/**
 * @swagger
 * /api/tasks/{id}:
 *   get:
 *     summary: Get one task
 *     description: >
 *       Full record plus subtasks, links in both directions, related CRM
 *       records, checklist and `parent` ({ key, title, type } for the
 *       breadcrumb). `id` may also be the task KEY (WEB-142), current or
 *       retired — that is what the task's own page URL carries. Every
 *       /api/tasks/{id} route accepts a key the same way.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string }, description: Task id or key }]
 *     responses:
 *       200: { description: Task }
 *   put:
 *     summary: Update a task
 *     description: >
 *       Pass `expectedUpdatedAt` for optimistic locking — otherwise two people
 *       editing the same description means the second save silently destroys
 *       the first.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title: { type: string }
 *               description: { type: string }
 *               priority: { type: string }
 *               type: { type: string }
 *               startDate: { type: string, format: date, nullable: true }
 *               dueDate: { type: string, format: date, nullable: true }
 *               estimateHours: { type: number, nullable: true }
 *               remainingEstimate: { type: number, nullable: true }
 *               storyPoints: { type: number, nullable: true }
 *               labels: { type: array, items: { type: string } }
 *               isBlocked: { type: boolean }
 *               blockedReason: { type: string }
 *               expectedUpdatedAt: { type: string, format: date-time }
 *     responses:
 *       200: { description: Updated }
 *       409: { description: "Stale write (code STALE_WRITE)" }
 *   delete:
 *     summary: Soft-delete a task
 *     description: Subtasks cascade, and links on both sides go with them.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Moved to trash }
 */
router.get('/:id',    requireAuth, requirePermission('tasks', 'read'),   getTask);
router.put('/:id',    requireAuth, requirePermission('tasks', 'update'), updateTask);
router.delete('/:id', requireAuth, requirePermission('tasks', 'delete'), deleteTask);

/**
 * @swagger
 * /api/tasks/{id}/restore:
 *   post:
 *     summary: Restore a soft-deleted task
 *     description: If its parent no longer exists the task is promoted to top level rather than orphaned into invisibility.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Restored }
 */
router.post('/:id/restore', requireAuth, requirePermission('tasks', 'update'), restoreTask);

/**
 * @swagger
 * /api/tasks/{id}/status:
 *   patch:
 *     summary: Board drag — move a task to another column
 *     description: >
 *       The body carries the two NEIGHBOURS, not an index — the server computes
 *       the rank between them, so two people dragging at once can't corrupt the
 *       ordering. Send neither (a status picked from a dropdown) and the task
 *       keeps its place — the rank is global per project, so a new column needs
 *       no new rank. WIP limits are soft by default (a `wipWarning` in the
 *       response); project settings.enforceWipLimit makes it a hard 422.
 *     tags: [Tasks]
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
 *               status: { type: string }
 *               beforeTaskId: { type: string }
 *               afterTaskId:  { type: string }
 *     responses:
 *       200: { description: Moved }
 *       422: { description: "WIP limit reached (code WIP_LIMIT_REACHED) when enforcement is on" }
 */
router.patch('/:id/status', requireAuth, requirePermission('tasks', 'update'), moveTaskStatus);

/**
 * @swagger
 * /api/tasks/{id}/move:
 *   patch:
 *     summary: Reorder within the same column
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               beforeTaskId: { type: string }
 *               afterTaskId:  { type: string }
 *     responses:
 *       200: { description: New rank }
 */
router.patch('/:id/move', requireAuth, requirePermission('tasks', 'update'), moveTask);

/**
 * @swagger
 * /api/tasks/{id}/assign:
 *   patch:
 *     summary: Assign or unassign
 *     description: >
 *       Accepts an id or a plain name. Returns a `leaveWarning` when the task's
 *       due date falls on a day the new assignee is on approved leave — read
 *       from the Leave module, warned rather than blocked.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               assigneeId:   { type: string, nullable: true }
 *               assigneeName: { type: string }
 *     responses:
 *       200: { description: Assigned }
 */
router.patch('/:id/assign', requireAuth, requirePermission('tasks', 'update'), assignTask);

/**
 * @swagger
 * /api/tasks/{id}/schedule:
 *   patch:
 *     summary: Set start and due dates (Gantt drag)
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               startDate: { type: string, format: date, nullable: true }
 *               dueDate:   { type: string, format: date, nullable: true }
 *     responses:
 *       200: { description: Rescheduled }
 *       422: { description: startDate after dueDate }
 */
router.patch('/:id/schedule', requireAuth, requirePermission('tasks', 'update'), scheduleTask);

/**
 * @swagger
 * /api/tasks/{id}/subtasks:
 *   post:
 *     summary: Create a subtask
 *     description: Inherits projectId and sprintId from the parent. 422 if the parent is an epic or already a subtask.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:    { type: string }
 *               quickAdd: { type: string }
 *     responses:
 *       201: { description: Created }
 */
router.post('/:id/subtasks', requireAuth, requirePermission('tasks', 'write'), createSubtask);

/**
 * @swagger
 * /api/tasks/{id}/parent:
 *   patch:
 *     summary: Promote, demote or re-parent a task
 *     description: Keeps comments, time logs and history — people restructure constantly, and delete-and-recreate loses the thread.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               parentTaskId: { type: string, nullable: true, description: null promotes to top level }
 *               type: { type: string, description: The type it should hold at the new level }
 *     responses:
 *       200: { description: Re-parented }
 *       422: { description: Hierarchy rule violated }
 */
router.patch('/:id/parent', requireAuth, requirePermission('tasks', 'update'), changeTaskParent);

/**
 * @swagger
 * /api/tasks/{id}/project:
 *   patch:
 *     summary: Move a task to another project
 *     description: >
 *       The task is RE-KEYED (a WEB- key living in project APP lies about where
 *       it is) and its old key is kept in `previousKeys`, so every shared link,
 *       comment reference and bookmark still resolves. Subtasks move with it;
 *       sprint and milestone are cleared because both belong to the old project.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [projectId]
 *             properties:
 *               projectId: { type: string }
 *               status:    { type: string, description: Column in the target project; defaults to the first with the same category }
 *     responses:
 *       200: { description: Moved and re-keyed }
 *       422: { description: Already there, or it's a subtask (move the parent) }
 */
router.patch('/:id/project', requireAuth, requirePermission('tasks', 'update'), moveTaskToProject);

/**
 * @swagger
 * /api/tasks/{id}/team:
 *   patch:
 *     summary: Move a task (and its subtasks) to another team of the same project
 *     description: Re-keys the task (CWD-TECH-4 → CWD-SEO-9; the old key keeps resolving), clears its sprint, and unassigns anyone who isn't on the new team.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [teamId]
 *             properties:
 *               teamId: { type: string }
 *     responses:
 *       200: { description: Moved }
 *       422: { description: Already in that team / subtask / project has no teams }
 */
router.patch('/:id/team', requireAuth, requirePermission('tasks', 'update'), changeTaskTeam);

/**
 * @swagger
 * /api/tasks/{id}/clone:
 *   post:
 *     summary: Clone a task
 *     description: Checklist items are copied unticked — a clone is new work, not finished work.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title: { type: string }
 *               includeSubtasks:  { type: boolean, default: true }
 *               includeChecklist: { type: boolean, default: true }
 *     responses:
 *       201: { description: Cloned }
 */
router.post('/:id/clone', requireAuth, requirePermission('tasks', 'write'), cloneTask);

/**
 * @swagger
 * /api/tasks/{id}/links:
 *   get:
 *     summary: Links in both directions
 *     description: >
 *       One row per relationship, stored in one direction; the inverse label is
 *       rendered at read time (blocks ↔ is blocked by), so the two sides can
 *       never drift. A link to a task in a project the caller can't see comes
 *       back as `{ restricted: true }` — never a leaked title.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Links grouped by rendered label }
 *   post:
 *     summary: Link this task to another
 *     description: >
 *       `target` accepts a task key (WEB-142) as readily as an id, because
 *       people link by key. Cycle detection runs on `blocks` only — relates_to
 *       cycles are harmless and common, so it doesn't pay to prevent them.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [target, type]
 *             properties:
 *               target: { type: string, example: WEB-142 }
 *               type:   { type: string, enum: [blocks, relates_to, duplicates, causes, clones] }
 *     responses:
 *       201: { description: Linked }
 *       409: { description: Duplicate, contradiction, or a blocking cycle (code BLOCK_CYCLE) }
 *       422: { description: Self-link }
 */
router.get('/:id/links',  requireAuth, requirePermission('tasks', 'read'),   listTaskLinks);
router.post('/:id/links', requireAuth, requirePermission('tasks', 'update'), createTaskLink);

/**
 * @swagger
 * /api/tasks/{id}/links/{linkId}:
 *   delete:
 *     summary: Remove a link
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: linkId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 */
router.delete('/:id/links/:linkId', requireAuth, requirePermission('tasks', 'update'), deleteTaskLink);

/**
 * @swagger
 * /api/tasks/{id}/related:
 *   post:
 *     summary: Link a task to a CRM record
 *     description: >
 *       Lead, Deal, Client or Support Ticket. Kept separate from task links on
 *       purpose — cycle detection, inverse labels and blocking semantics are
 *       all meaningless for a Lead.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [module, entityId]
 *             properties:
 *               module:   { type: string, enum: [lead, deal, client, supportTicket] }
 *               entityId: { type: string }
 *     responses:
 *       201: { description: Linked }
 */
router.post('/:id/related', requireAuth, requirePermission('tasks', 'update'), addRelatedRecord);

/**
 * @swagger
 * /api/tasks/{id}/related/{recordId}:
 *   delete:
 *     summary: Unlink a CRM record
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: recordId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Unlinked }
 */
router.delete('/:id/related/:recordId', requireAuth, requirePermission('tasks', 'update'), removeRelatedRecord);

/**
 * @swagger
 * /api/tasks/{id}/attachments:
 *   get:
 *     summary: List a task's attachments
 *     description: Confirmed files attached directly to the task (not comment files). Filters — uploadedBy (id or `me`), mimeGroup (CSV), q.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "{ files, total, totalSizeBytes }" }
 */
router.get('/:id/attachments', requireAuth, requirePermission('tasks', 'read'), listTaskAttachments);

/**
 * @swagger
 * /api/tasks/{id}/attachments/upload-url:
 *   post:
 *     summary: Step 1 of attaching a file to a task — issue a presigned PUT URL
 *     description: Storage quota is checked here, before the upload. PUT the bytes to uploadUrl, then call confirm.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fileName, mimeType, sizeBytes]
 *             properties:
 *               fileName:  { type: string }
 *               mimeType:  { type: string }
 *               sizeBytes: { type: integer }
 *     responses:
 *       201: { description: "{ fileId, uploadUrl, key }" }
 *       413: { description: STORAGE_LIMIT_REACHED }
 */
router.post('/:id/attachments/upload-url', requireAuth, requirePermission('tasks', 'update'), taskUploadUrl);

/**
 * @swagger
 * /api/tasks/{id}/attachments/{fileId}/confirm:
 *   post:
 *     summary: Step 3 — verify the object landed in S3 and attach it to the task
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: fileId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ file, attachmentCount }" }
 */
router.post('/:id/attachments/:fileId/confirm', requireAuth, requirePermission('tasks', 'update'), taskConfirmUpload);

/**
 * @swagger
 * /api/tasks/{id}/checklist:
 *   post:
 *     summary: Add a checklist item
 *     description: The lightweight alternative to a subtask — no status, no assignee, no estimate.
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [text], properties: { text: { type: string } } }
 *     responses:
 *       201: { description: Added }
 */
router.post('/:id/checklist', requireAuth, requirePermission('tasks', 'update'), addChecklistItem);

/**
 * @swagger
 * /api/tasks/{id}/checklist/{itemId}:
 *   patch:
 *     summary: Tick or rename a checklist item
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: itemId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { done: { type: boolean }, text: { type: string } } }
 *     responses:
 *       200: { description: Updated }
 *   delete:
 *     summary: Remove a checklist item
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: itemId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 */
router.patch('/:id/checklist/:itemId',  requireAuth, requirePermission('tasks', 'update'), updateChecklistItem);
router.delete('/:id/checklist/:itemId', requireAuth, requirePermission('tasks', 'update'), deleteChecklistItem);

/**
 * @swagger
 * /api/tasks/{id}/activity:
 *   post:
 *     summary: Add a manual note to the task timeline
 *     tags: [Tasks]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [text], properties: { text: { type: string }, type: { type: string } } }
 *     responses:
 *       201: { description: Added }
 */
router.post('/:id/activity', requireAuth, requirePermission('tasks', 'update'), addTaskActivity);

export default router;
