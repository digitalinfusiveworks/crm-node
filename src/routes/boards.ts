import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import { getBoard, getBacklog, rankBacklog, getGantt, getProjectOverview } from '../controllers/boards';
import {
  createSprint, listSprints, sprintPlanning, sprintVelocity,
} from '../controllers/sprints';
import {
  projectUploadUrl, projectConfirmUpload, updateProjectDocument,
  listProjectFiles, getDownloadUrl, deleteAttachment,
} from '../controllers/attachments';
import { exportGantt, exportProjectFiles } from '../controllers/exports';

/**
 * Mounted at /api/projects alongside routes/projects.ts — these are the
 * project-scoped views (board, backlog, planning, Gantt, files) rather than
 * the project record itself.
 */
const router = Router();

/**
 * @swagger
 * /api/projects/{id}/board:
 *   get:
 *     summary: The board — Kanban or Scrum
 *     description: >
 *       A Scrum board is NOT a Kanban board with a filter. Kanban is every
 *       open task with no time box; Scrum is scoped to a sprint and carries a
 *       sprint header (goal, days remaining, committed vs completed points)
 *       that Kanban has no use for. They share columns and cards, which is why
 *       one endpoint serves both, but `type` is explicit rather than inferred.
 *
 *       Asking for a Scrum board with no active sprint returns
 *       `{ needsSprint: true }` and an empty board — not a 404 — so the UI can
 *       show "start a sprint".
 *
 *       Pagination is PER COLUMN (`limitPerColumn` + a per-column
 *       `nextCursor`). One page/limit across a whole board would let 200 cards
 *       in "Done" push "In Progress" off the first page entirely. To load more
 *       of ONE column, call again with `column=<key>&cursor=<that column's
 *       nextCursor>` (same filters); the response then holds just that column.
 *       The cursor is opaque — pass it back unchanged.
 *
 *       Each column reports `wipCount` and `wipBreached`, counted the way the
 *       drag check counts: cards on this board (the sprint on Scrum, all on
 *       Kanban), ignoring quick filters.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: type, schema: { type: string, enum: [kanban, scrum] }, description: Defaults to scrum when the project has sprints enabled }
 *       - { in: query, name: sprintId, schema: { type: string }, description: "Scrum only — pass an id to review a COMPLETED sprint's board, which retros need" }
 *       - { in: query, name: swimlane, schema: { type: string, enum: [none, assignee, epic, story, priority] }, description: "`story` groups subtasks under their parent — the classic Scrum layout" }
 *       - { in: query, name: limitPerColumn, schema: { type: integer, default: 50, maximum: 200 } }
 *       - { in: query, name: column, schema: { type: string }, description: "Load more for this column key only (with `cursor`)" }
 *       - { in: query, name: cursor, schema: { type: string }, description: "The column's nextCursor from the previous response — requires `column`" }
 *       - { in: query, name: assigneeId, schema: { type: string }, description: Quick filters — every attribute filter from GET /api/tasks works here }
 *       - { in: query, name: labels,   schema: { type: string } }
 *       - { in: query, name: taskType, schema: { type: string }, description: "Task-type quick filter (`type` is the board type)" }
 *       - { in: query, name: priority, schema: { type: string } }
 *       - { in: query, name: q,        schema: { type: string } }
 *     responses:
 *       200: { description: "Columns with per-column totals, wipCount and cursors, swimlane definitions, and a sprint block on Scrum boards" }
 *       400: { description: "cursor without column, or an unknown column key" }
 *       422: { description: "type=scrum on a project with sprints disabled (code SPRINTS_DISABLED)" }
 */
router.get('/:id/board', requireAuth, requirePermission('tasks', 'read'), getBoard);

/**
 * @swagger
 * /api/projects/{id}/backlog:
 *   get:
 *     summary: The ranked backlog
 *     description: >
 *       Tasks with no sprint that aren't done — done-but-never-sprinted tasks
 *       are noise in a planning view.
 *
 *       CURSOR-paged, not page-paged: backlogs run to hundreds of items,
 *       people scroll rather than jump to page 7, and a cursor survives
 *       someone else re-ranking mid-scroll where offset pagination silently
 *       skips or repeats rows.
 *
 *       Returns `totalPoints` and `totalEstimateHours` for the FILTERED SET,
 *       not just the page — planning is arithmetic, and a backlog that can't
 *       tell you what your selection adds up to is decoration.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: cursor, schema: { type: string }, description: The previous page's nextCursor }
 *       - { in: query, name: limit,  schema: { type: integer, default: 50, maximum: 200 } }
 *       - { in: query, name: groupBy, schema: { type: string, enum: [epic, none] }, description: Epic grouping is how backlogs are actually groomed }
 *       - { in: query, name: type,        schema: { type: string } }
 *       - { in: query, name: priority,    schema: { type: string } }
 *       - { in: query, name: assigneeId,  schema: { type: string } }
 *       - { in: query, name: labels,      schema: { type: string } }
 *       - { in: query, name: hasEstimate, schema: { type: boolean } }
 *       - { in: query, name: epicId,      schema: { type: string } }
 *       - { in: query, name: q,           schema: { type: string } }
 *     responses:
 *       200: { description: Ranked items plus filtered-set totals and a nextCursor }
 */
router.get('/:id/backlog', requireAuth, requirePermission('tasks', 'read'), getBacklog);

/**
 * @swagger
 * /api/projects/{id}/backlog/rank:
 *   patch:
 *     summary: Re-rank backlog items
 *     description: >
 *       Takes an ARRAY of task ids so dragging a multi-selection moves as one
 *       block, keeping its internal order. Same neighbour-based LexoRank logic
 *       as the board.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [taskIds]
 *             properties:
 *               taskIds:      { type: array, items: { type: string } }
 *               beforeTaskId: { type: string }
 *               afterTaskId:  { type: string }
 *     responses:
 *       200: { description: New ranks }
 */
router.patch('/:id/backlog/rank', requireAuth, requirePermission('tasks', 'update'), rankBacklog);

/**
 * @swagger
 * /api/projects/{id}/sprint-planning:
 *   get:
 *     summary: The two-pane planning screen, in one call
 *     description: >
 *       A backlog page, the target sprint's current contents, and the capacity
 *       block together. Three separate calls would make the client reconcile
 *       totals that must agree.
 *
 *       Capacity is the value TYPED on the sprint (capacityPoints /
 *       capacityHours), compared against what's actually committed — a sum
 *       over the sprint's own tasks, with a per-assignee breakdown. No leave,
 *       shift or attendance lookups, so the screen stays one fast query. When
 *       no capacity has been set the comparison fields are null rather than a
 *       made-up number.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: sprintId, schema: { type: string }, description: Defaults to the next planned sprint }
 *       - { in: query, name: limit,    schema: { type: integer, default: 50 } }
 *     responses:
 *       200: { description: "{ sprint, sprintTasks, backlog, capacity }" }
 */
router.get('/:id/sprint-planning', requireAuth, requirePermission('tasks', 'read'), sprintPlanning);


/**
 * @swagger
 * /api/projects/{id}/overview:
 *   get:
 *     summary: The Overview tab
 *     description: Task counts by category, overdue/unassigned/blocked counts, estimate-vs-actual variance, budget burn, upcoming milestones, the active sprint and recent activity.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Overview stats }
 */
router.get('/:id/overview', requireAuth, requirePermission('projects', 'read'), getProjectOverview);

/**
 * @swagger
 * /api/projects/{id}/gantt:
 *   get:
 *     summary: One payload for the whole Gantt chart
 *     description: >
 *       Tasks with dates, `blocks` links as dependency arrows, milestones and
 *       sprint bands. Tasks with NO dates come back in a separate `undated`
 *       array rather than being silently dropped — otherwise users report "my
 *       tasks vanished from the timeline".
 *
 *       v1 draws the arrows and lets you drag dates. It does NOT auto-reschedule
 *       downstream tasks or compute a critical path; that is a separate project.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: assigneeId, schema: { type: string } }
 *       - { in: query, name: type,       schema: { type: string } }
 *       - { in: query, name: statusCategory, schema: { type: string } }
 *       - { in: query, name: includeCompleted, schema: { type: boolean, default: true } }
 *     responses:
 *       200: { description: "{ tasks, undated, dependencies, milestones, sprintBands }" }
 */
router.get('/:id/gantt', requireAuth, requirePermission('tasks', 'read'), getGantt);

/**
 * @swagger
 * /api/projects/{id}/gantt/export:
 *   get:
 *     summary: Flat schedule as CSV
 *     description: Task, start, end, duration, predecessors, % complete. Opens in MS Project and Excel.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "text/csv" }
 */
router.get('/:id/gantt/export', requireAuth, requirePermission('tasks', 'read'), exportGantt);

/**
 * @swagger
 * /api/projects/{id}/sprints:
 *   get:
 *     summary: List sprints
 *     description: Each row carries live task/done/points counts, so the sprint dropdown needs no follow-up call.
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string }, description: "CSV of planned,active,completed" }
 *       - { in: query, name: from,   schema: { type: string, format: date } }
 *       - { in: query, name: to,     schema: { type: string, format: date } }
 *     responses:
 *       200: { description: Sprints, newest first }
 *   post:
 *     summary: Create a sprint
 *     description: Overlapping sprints in one project are rejected — they make "which sprint is this task in" ambiguous.
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, startDate, endDate]
 *             properties:
 *               name:      { type: string }
 *               goal:      { type: string }
 *               startDate: { type: string, format: date }
 *               endDate:   { type: string, format: date }
 *               capacityPoints: { type: number }
 *               capacityHours:  { type: number }
 *     responses:
 *       201: { description: Created }
 *       422: { description: Dates overlap an existing sprint, or sprints are disabled for this project }
 */
router.get('/:id/sprints',  requireAuth, requirePermission('tasks', 'read'),  listSprints);
router.post('/:id/sprints', requireAuth, requirePermission('tasks', 'write'), createSprint);

/**
 * @swagger
 * /api/projects/{id}/velocity:
 *   get:
 *     summary: Completed points across recent sprints
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 6, maximum: 20 } }
 *     responses:
 *       200: { description: Per-sprint committed vs completed, plus an average }
 */
router.get('/:id/velocity', requireAuth, requirePermission('tasks', 'read'), sprintVelocity);

/**
 * @swagger
 * /api/projects/{id}/documents/upload-url:
 *   post:
 *     summary: Get a presigned URL for a project document
 *     description: >
 *       The browser PUTs the bytes straight to S3, so Express never handles the
 *       file body and a 40MB upload doesn't occupy a Node worker. Storage quota
 *       is checked HERE, not at confirm — telling someone they're out of space
 *       after the upload finished is a bad way to deliver that news.
 *     tags: [Projects]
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
 *       201: { description: "{ fileId, uploadUrl }" }
 *       400: { description: File type or size not allowed for this module }
 *       413: { description: "Would exceed the plan's storage allowance (code STORAGE_LIMIT_REACHED)" }
 */
router.post('/:id/documents/upload-url', requireAuth, requirePermission('projects', 'write'), projectUploadUrl);

/**
 * @swagger
 * /api/projects/{id}/documents/{fileId}/confirm:
 *   post:
 *     summary: Confirm a project document upload
 *     description: HeadObjects the file and records its REAL size and content-type — never what the client claimed.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: fileId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Confirmed }
 *       422: { description: The object has not arrived in storage yet }
 */
router.post('/:id/documents/:fileId/confirm', requireAuth, requirePermission('projects', 'write'), projectConfirmUpload);

/**
 * @swagger
 * /api/projects/{id}/documents/{fileId}:
 *   patch:
 *     summary: Rename or describe a project document
 *     description: The S3 key never changes — renaming a stored object is a copy-and-delete, and there's no reason to pay that just to change a label.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: fileId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               originalName: { type: string }
 *               description:  { type: string }
 *               label:        { type: string }
 *     responses:
 *       200: { description: Updated }
 */
router.patch('/:id/documents/:fileId', requireAuth, requirePermission('projects', 'update'), updateProjectDocument);

/**
 * @swagger
 * /api/projects/{id}/files:
 *   get:
 *     summary: Every file in the project
 *     description: >
 *       Project documents PLUS every task attachment PLUS every comment
 *       attachment — one query, thanks to the denormalised projectId on
 *       FileAsset. Without that field this would mean finding the project's
 *       tasks first and then querying files by that id list.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: id, required: true, schema: { type: string } }
 *       - { in: query, name: source,     schema: { type: string }, description: "CSV of project,task,comment" }
 *       - { in: query, name: taskId,     schema: { type: string } }
 *       - { in: query, name: mimeGroup,  schema: { type: string }, description: "CSV of image,pdf,document,spreadsheet,archive,other — mapped server-side so the client never parses a MIME string to draw an icon" }
 *       - { in: query, name: uploadedBy, schema: { type: string } }
 *       - { in: query, name: from,       schema: { type: string, format: date } }
 *       - { in: query, name: to,         schema: { type: string, format: date } }
 *       - { in: query, name: q,          schema: { type: string } }
 *       - { in: query, name: sort,       schema: { type: string, default: '-createdAt' } }
 *     responses:
 *       200: { description: Files plus totalSizeBytes for the filtered set }
 */
router.get('/:id/files', requireAuth, requirePermission('projects', 'read'), listProjectFiles);

/**
 * @swagger
 * /api/projects/{id}/files/export:
 *   get:
 *     summary: File inventory as CSV
 *     description: What an auditor or a departing client asks for — "what documents do you hold for us?"
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "text/csv" }
 */
router.get('/:id/files/export', requireAuth, requirePermission('projects', 'read'), exportProjectFiles);

/**
 * @swagger
 * /api/projects/{id}/files/{fileId}/url:
 *   get:
 *     summary: Fresh presigned download URL
 *     description: >
 *       Never a stored URL — a stored S3 URL either expires and breaks, or
 *       doesn't expire and leaks. Anything that isn't a plain image or PDF is
 *       forced to download rather than render, so a mislabelled HTML or SVG
 *       file can't execute against your own origin.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: fileId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ url, expiresInSeconds, inline }" }
 *   delete:
 *     summary: Delete a file
 *     description: Deletes the S3 object as well as the record, and frees the storage immediately.
 *     tags: [Projects]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: fileId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Deleted }
 */
router.get('/:id/files/:fileId/url',  requireAuth, requirePermission('projects', 'read'),   getDownloadUrl);
router.delete('/:id/files/:fileId',   requireAuth, requirePermission('projects', 'delete'), deleteAttachment);

export default router;