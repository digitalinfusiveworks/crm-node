import { Router } from 'express';
import { requireAuth, requireOwnerOrAdminAccess } from '../middleware/auth';
import {
  stopTimer, activeTimer, listTimeLogs,
  updateTimeLog, deleteTimeLog, getTimesheet,
  pendingTimesheets, approveTimeLogs, rejectTimeLogs, utilisationReport,
  timeIsAutomatic, teamTimeLogs,
} from '../controllers/timeLogs';
import { exportTimeLogs, exportTimesheet } from '../controllers/exports';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Time Tracking
 *   description: >
 *     Timer plus manual entry, at task level, with a weekly timesheet and an
 *     approval step.
 *
 *     Deliberately SEPARATE from Attendance: attendance answers "were you at
 *     work", this answers "what did you spend it on". They meet in exactly one
 *     report (logged ÷ attended = utilisation) and share no writes.
 *
 *     Two access rules, both enforced server-side: you can only log time
 *     against a project you're a MEMBER of (seeing a workspace-visible project
 *     is not permission to bill against it), and approval follows the
 *     REPORTING LINE, not the project — one approver per person, one weekly
 *     submission, however many projects they touch.
 */

/**
 * @swagger
 * /api/time-logs:
 *   post:
 *     summary: Log time manually
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [projectId]
 *             properties:
 *               projectId:   { type: string }
 *               taskId:      { type: string, description: Optional — project-level "general" time is loggable }
 *               minutes:     { type: integer }
 *               hours:       { type: number }
 *               date:        { type: string, format: date, description: Backdating is fine; dateKey is computed from this }
 *               description: { type: string }
 *               billable:    { type: boolean, description: Defaults to the project's billable flag }
 *     responses:
 *       201: { description: Created }
 *       403: { description: "Not a project member (code NOT_A_PROJECT_MEMBER), or time tracking unavailable on this plan" }
 *       422: { description: Time tracking disabled for this project }
 *   get:
 *     summary: List time entries
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: projectId,  schema: { type: string } }
 *       - { in: query, name: projectIds, schema: { type: string }, description: CSV }
 *       - { in: query, name: taskId,     schema: { type: string } }
 *       - { in: query, name: memberId,   schema: { type: string }, description: "CSV, or `me`. A member defaults to their own entries; other people's entries are returned only where the caller is their stamped reviewer. The workspace owner and Admins read everyone's, and without memberId they get everyone's." }
 *       - { in: query, name: from,       schema: { type: string, format: date }, description: "Filters on dateKey, not createdAt — a backdated entry lands in the right week" }
 *       - { in: query, name: to,         schema: { type: string, format: date } }
 *       - { in: query, name: status,     schema: { type: string }, description: "CSV of draft,submitted,approved,rejected" }
 *       - { in: query, name: billable,   schema: { type: boolean }, description: The filter the invoicing flow depends on }
 *       - { in: query, name: source,     schema: { type: string, enum: [timer, manual] }, description: Spot-checking data quality }
 *       - { in: query, name: clientId,   schema: { type: string }, description: Joins via project — "all time for this client this quarter" }
 *       - { in: query, name: minDuration, schema: { type: integer }, description: Minutes — finds 12-hour entries left by a forgotten timer }
 *       - { in: query, name: maxDuration, schema: { type: integer } }
 *       - { in: query, name: groupBy,    schema: { type: string, enum: [day, member, project, task] }, description: Returns totals instead of rows, so one endpoint serves the grid and the report }
 *     responses:
 *       200: { description: Entries or grouped totals }
 */
// Time is tracked automatically from task status (services/autoTimer.ts): nobody
// adds, starts or submits it by hand, and only the workspace owner and Admins
// can read it. Every read route below is behind requireOwnerOrAdminAccess.
router.post('/', requireAuth, timeIsAutomatic);
router.get('/',  requireOwnerOrAdminAccess, listTimeLogs);
/** Everyone's time with names filled in and a total per person (owner / Admin). */
router.get('/team', requireOwnerOrAdminAccess, teamTimeLogs);

/**
 * @swagger
 * /api/time-logs/timer/start:
 *   post:
 *     summary: Start a timer
 *     description: One running timer per person, enforced by a partial unique index — two tabs and two clicks can't race past it.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               projectId:   { type: string }
 *               taskId:      { type: string, description: projectId is derived from it when omitted }
 *               description: { type: string }
 *     responses:
 *       201: { description: Timer started }
 *       409: { description: "A timer is already running (code TIMER_ALREADY_RUNNING)" }
 */
router.post('/timer/start', requireAuth, timeIsAutomatic);

/**
 * @swagger
 * /api/time-logs/timer/stop:
 *   post:
 *     summary: Stop the running timer
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Stopped }
 *       404: { description: No timer running }
 */
router.post('/timer/stop', requireAuth, stopTimer);   // only ever finds an old hand-started timer

/**
 * @swagger
 * /api/time-logs/timer/active:
 *   get:
 *     summary: The caller's running timer
 *     description: Polled by the navbar widget so the timer survives navigation and reload.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ timer } or { timer: null }" }
 */
router.get('/timer/active', requireAuth, activeTimer);

/**
 * @swagger
 * /api/time-logs/timesheet:
 *   get:
 *     summary: The week grid
 *     description: Pre-shaped — rows are project/task, columns are days, with row and column totals.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to,   required: true, schema: { type: string, format: date } }
 *       - { in: query, name: memberId, schema: { type: string }, description: Defaults to the caller }
 *     responses:
 *       200: { description: Grid }
 */
router.get('/timesheet', requireOwnerOrAdminAccess, getTimesheet);

/**
 * @swagger
 * /api/time-logs/timesheet/export:
 *   get:
 *     summary: The week grid as CSV, days as columns
 *     description: The matrix shape accountants ask for specifically, rather than one row per entry.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to,   required: true, schema: { type: string, format: date } }
 *       - { in: query, name: memberId, schema: { type: string } }
 *     responses:
 *       200: { description: "text/csv" }
 */
router.get('/timesheet/export', requireOwnerOrAdminAccess, exportTimesheet);

/**
 * @swagger
 * /api/time-logs/export:
 *   get:
 *     summary: Export time entries as CSV
 *     description: >
 *       The highest-value export — payroll, client billing, and the manual
 *       bridge to invoicing. `from` and `to` are REQUIRED (max 12-month span):
 *       the date range bounds this export the way projectId bounds the task
 *       export.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to,   required: true, schema: { type: string, format: date } }
 *       - { in: query, name: projectId, schema: { type: string } }
 *       - { in: query, name: memberId,  schema: { type: string } }
 *       - { in: query, name: billable,  schema: { type: boolean } }
 *       - { in: query, name: status,    schema: { type: string } }
 *     responses:
 *       200: { description: "text/csv" }
 *       400: { description: Date range missing or over 12 months }
 */
router.get('/export', requireOwnerOrAdminAccess, exportTimeLogs);

/**
 * @swagger
 * /api/time-logs/submit:
 *   post:
 *     summary: Submit a week for approval
 *     description: >
 *       Flips draft and rejected entries in the range to `submitted` and stamps
 *       the reviewer — resolved at SUBMIT time, not at creation, so a draft
 *       sitting in a timesheet for four days never carries a stale approver.
 *       A running timer blocks submission.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               from: { type: string, format: date }
 *               to:   { type: string, format: date, description: Defaults to from + 6 days }
 *     responses:
 *       200: { description: "{ submitted, reviewerId }" }
 *       422: { description: A timer is still running, or nothing to submit }
 */
router.post('/submit', requireAuth, timeIsAutomatic);

/**
 * @swagger
 * /api/time-logs/pending:
 *   get:
 *     summary: The approver queue
 *     description: >
 *       Entries where the caller is the stamped reviewer, one row per member
 *       per Monday–Sunday week. `from`/`to` are that week's Monday and Sunday
 *       (pass them to bulk-approve / bulk-reject); `firstDate`/`lastDate` are
 *       the first and last days with entries.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Pending submissions }
 */
router.get('/pending', requireOwnerOrAdminAccess, pendingTimesheets);

/**
 * @swagger
 * /api/time-logs/bulk-approve:
 *   patch:
 *     summary: Approve a whole week in one click
 *     description: How managers actually work — one decision, not thirty.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [memberId, from]
 *             properties:
 *               memberId: { type: string }
 *               from:     { type: string, format: date }
 *               to:       { type: string, format: date }
 *     responses:
 *       200: { description: Approved }
 *       422: { description: "Self-approval (code SELF_APPROVAL)" }
 */
router.patch('/bulk-approve', requireOwnerOrAdminAccess, approveTimeLogs);

/**
 * @swagger
 * /api/time-logs/bulk-reject:
 *   patch:
 *     summary: Reject a whole week
 *     description: reviewNote is required — a rejection with no reason just generates a support conversation.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [memberId, from, reviewNote]
 *             properties:
 *               memberId:   { type: string }
 *               from:       { type: string, format: date }
 *               to:         { type: string, format: date }
 *               reviewNote: { type: string }
 *     responses:
 *       200: { description: Rejected }
 */
router.patch('/bulk-reject', requireOwnerOrAdminAccess, rejectTimeLogs);

/**
 * @swagger
 * /api/time-logs/reports/utilisation:
 *   get:
 *     summary: Logged hours vs attended hours
 *     description: >
 *       The one report where time tracking and Attendance meet. Where
 *       attendance data is unavailable the row's utilisation is null rather
 *       than guessed, and the response says so.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, required: true, schema: { type: string, format: date } }
 *       - { in: query, name: to,   required: true, schema: { type: string, format: date } }
 *       - { in: query, name: memberId, schema: { type: string } }
 *     responses:
 *       200: { description: Per-member utilisation }
 */
router.get('/reports/utilisation', requireOwnerOrAdminAccess, utilisationReport);

/**
 * @swagger
 * /api/time-logs/{id}:
 *   put:
 *     summary: Edit a time entry
 *     description: Own entries only, and only while draft or rejected — approved time is a financial record, and editing it after sign-off would silently change what was billed.
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               minutes:     { type: integer }
 *               hours:       { type: number }
 *               date:        { type: string, format: date }
 *               description: { type: string }
 *               billable:    { type: boolean }
 *     responses:
 *       200: { description: Updated }
 *       422: { description: "Entry is submitted or approved (code TIMELOG_LOCKED)" }
 *   delete:
 *     summary: Delete a time entry
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Deleted }
 *       422: { description: Approved time cannot be deleted }
 */
router.put('/:id',    requireOwnerOrAdminAccess, updateTimeLog);
router.delete('/:id', requireOwnerOrAdminAccess, deleteTimeLog);

/**
 * @swagger
 * /api/time-logs/{id}/approve:
 *   patch:
 *     summary: Approve one entry
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Approved }
 * /api/time-logs/{id}/reject:
 *   patch:
 *     summary: Reject one entry
 *     tags: [Time Tracking]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reviewNote], properties: { reviewNote: { type: string } } }
 *     responses:
 *       200: { description: Rejected }
 */
router.patch('/:id/approve', requireOwnerOrAdminAccess, approveTimeLogs);
router.patch('/:id/reject',  requireOwnerOrAdminAccess, rejectTimeLogs);

export default router;