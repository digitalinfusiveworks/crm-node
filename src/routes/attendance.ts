import { setAttendanceTimes } from '../controllers/attendanceEdit';
import { Router } from 'express';
import {
  getGeoSettings, updateGeoSettings, setBranchGeo, getGeoAudit, getLocationReport, getGeoStatus, verifyLocation,
} from '../controllers/geofence';
import {
  getWFHDetail, revokeWFH, requestWFHCancellation, decideWFHCancellation,
  wfhAttachmentUploadUrl, wfhAttachmentConfirm, wfhAttachmentDownload,
} from '../controllers/wfhLifecycle';
import { listOfficeAssignments, assignOffice } from '../controllers/officeAssignments';
import { listMyPlaces, addPlace, removePlace, listPlacesForReview, listPlaceHistory, reviewPlace, updatePlace } from '../controllers/wfhPlaces';
import { rateLimit } from '../middleware/rateLimit';
import { requireAuth, requireMember, requireWorkspaceUser, requireOwnerOrTeamAccess, requireOwnerOrAdminAccess } from '../middleware/auth';
import {
  checkIn,
  checkOut,
  getToday,
  getMyHistory,
  getTeamAttendance,
   getTeamAttendanceRange,
  getMemberHistory,
  getSummary,
   getMyAttendanceRange
} from '../controllers/attendance';
import {
  submitCorrection,
  getPendingCorrections,
  approveCorrection,
  rejectCorrection,
  getMyCorrectionRequests,
} from '../controllers/attendanceCorrection';
import {
  submitWFHRequest,
  getMyWFHRequests,
  cancelWFHRequest,
  getPendingWFHRequests,
  approveWFHRequest,
  rejectWFHRequest,
  getAllWFHRequests,
  getWFHSettings,
  updateWFHSettings,
  getWFHLimits,
  setMemberWFHLimit,
  getWFHCalendar,
  assignWFH,
} from '../controllers/wfh';

const router = Router();

// Per person, not per IP: a whole office usually shares one address.
const punchLimiter = rateLimit({
  windowMs: 60_000, max: 20, name: 'attendance-punch', code: 'RATE_LIMITED',
  key: (req) => String((req as any).userId), message: 'Too many attempts. Please wait a minute and try again.',
});

/**
 * @swagger
 * tags:
 *   name: Attendance
 *   description: Attendance tracking — check-in/out (team members) and reports (owner)
 */

// ─── Team-member routes ───────────────────────────────────────────────────────

/**
 * @swagger
 * /api/attendance/checkin:
 *   patch:
 *     summary: Check in for today
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Records the check-in time. Automatically determines late status
 *       based on the member's assigned shift (or workspace default shift).
 *       Only one check-in is allowed per day. No request body required.
 *     responses:
 *       201:
 *         description: Checked in successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:    { type: string }
 *                 attendance: { type: object }
 *       409:
 *         description: Already checked in today
 *       403:
 *         description: Team member access required
 */
/**
 * @swagger
 * /api/attendance/admin/record:
 *   put:
 *     summary: Owner or Admin sets a person's check-in and check-out (IST) for one day
 *     tags: [Attendance]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Saved; hours, late mark, day status and leave deduction recalculated
 */
router.put('/admin/record', requireOwnerOrAdminAccess, setAttendanceTimes);

router.patch('/checkin', requireAuth, punchLimiter, checkIn);

/**
 * @swagger
 * /api/attendance/checkout:
 *   patch:
 *     summary: Check out for today
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Records the check-out time and calculates hours worked.
 *       Only one check-out per day. If a member forgets, they are
 *       automatically checked out at midnight by the cron job.
 *       No request body required.
 *     responses:
 *       200:
 *         description: Checked out successfully
 *       404:
 *         description: No check-in found for today
 *       409:
 *         description: Already checked out today
 */
router.patch('/checkout', requireAuth, punchLimiter, checkOut);

/**
 * @swagger
 * /api/attendance/today:
 *   get:
 *     summary: Get my attendance record for today
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Today's attendance record (null if not checked in yet)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 attendance:
 *                   nullable: true
 *                   type: object
 *                   properties:
 *                     checkIn:        { type: string, format: date-time }
 *                     checkOut:       { type: string, format: date-time, nullable: true }
 *                     isLate:         { type: boolean }
 *                     isAutoCheckout: { type: boolean }
 *                     hoursWorked:      { type: number, nullable: true, description: "Decimal hours, e.g. 8.98" }
 *                     hoursWorkedLabel: { type: string, nullable: true, description: "Human-readable label, e.g. '8h 59m'" }
 *                     shiftSnapshot:  { type: object }
 */
router.get('/today', requireAuth, getToday);

/**
 * @swagger
 * /api/attendance/my:
 *   get:
 *     summary: Get my attendance history for a month
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: month
 *         schema:
 *           type: string
 *           example: "2026-06"
 *         description: Month in YYYY-MM format. Defaults to current month.
 *     responses:
 *       200:
 *         description: Monthly attendance records with summary
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 month:   { type: string }
 *                 summary:
 *                   type: object
 *                   properties:
 *                     totalDays:  { type: integer }
 *                     present:    { type: integer }
 *                     late:       { type: integer }
 *                     totalHours: { type: number }
 *                 records: { type: array, items: { type: object } }
 */
router.get('/my', requireAuth, getMyHistory);


router.get('/my-range', requireAuth, getMyAttendanceRange);

// ─── Owner / admin routes ─────────────────────────────────────────────────────

/**
 * @swagger
 * /api/attendance/team:
 *   get:
 *     summary: Get team attendance for a specific date (admin)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: date
 *         schema:
 *           type: string
 *           example: "2026-06-24"
 *         description: Date in YYYY-MM-DD format. Defaults to today.
 *     responses:
 *       200:
 *         description: All attendance records for the workspace on that date
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 date:    { type: string }
 *                 summary:
 *                   type: object
 *                   properties:
 *                     total:      { type: integer, description: "Total workspace headcount (all members + owner)" }
 *                     scheduled:  { type: integer, description: "How many were actually expected to work this day, per their shift's workDays" }
 *                     present:    { type: integer }
 *                     late:       { type: integer }
 *                     checkedOut: { type: integer }
 *                     stillIn:    { type: integer }
 *                     absent:     { type: integer, description: "Scheduled to work today but no check-in" }
 *                     dayOff:     { type: integer, description: "Not scheduled to work today per their shift — excluded from absent" }
 *                 records:        { type: array, items: { type: object }, description: "Each record includes shiftSnapshot { name, startTime, endTime } captured at check-in" }
 *                 absentMembers:  { type: array, items: { type: object }, description: "Members scheduled today with no check-in. Each includes shift { name, startTime, endTime } — their currently effective shift" }
 *                 offDutyMembers: { type: array, items: { type: object }, description: "Members not scheduled to work today. Each includes shift { name, startTime, endTime }" }
 */
router.get('/team', requireOwnerOrTeamAccess, getTeamAttendance);
router.get('/team-range', requireOwnerOrTeamAccess, getTeamAttendanceRange);

/**
 * @swagger
 * /api/attendance/summary:
 *   get:
 *     summary: Dashboard summary stats (admin)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: month
 *         schema:
 *           type: string
 *           example: "2026-06"
 *         description: Month in YYYY-MM format. Defaults to current month.
 *     responses:
 *       200:
 *         description: Today's snapshot + monthly aggregate
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 today:
 *                   type: object
 *                   properties:
 *                     present:    { type: integer }
 *                     late:       { type: integer }
 *                     checkedOut: { type: integer }
 *                     stillIn:    { type: integer }
 *                 month:
 *                   type: object
 *                   properties:
 *                     label:         { type: string }
 *                     totalPunches:  { type: integer }
 *                     latePunches:   { type: integer }
 *                     autoCheckouts: { type: integer }
 */
router.get('/summary', requireOwnerOrTeamAccess, getSummary);

/**
 * @swagger
 * /api/attendance/member/{memberId}:
 *   get:
 *     summary: Get a specific team member's attendance history (admin)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: memberId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: month
 *         schema:
 *           type: string
 *           example: "2026-06"
 *         description: Month in YYYY-MM format. Defaults to current month.
 *     responses:
 *       200:
 *         description: Member's monthly attendance records with summary
 */
router.get('/member/:memberId', requireOwnerOrTeamAccess, getMemberHistory);

// ─── Correction request routes ────────────────────────────────────────────────

/**
 * @swagger
 * /api/attendance/corrections/pending:
 *   get:
 *     summary: List pending correction requests assigned to me (manager or owner)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Returns all pending correction requests where the caller is the
 *       assigned reviewer. Works for both the workspace owner (User token)
 *       and a team member who is a reporting manager (member token).
 *     responses:
 *       200:
 *         description: List of pending corrections with attendance and member details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:       { type: integer }
 *                 corrections: { type: array, items: { type: object } }
 */
router.get('/corrections/pending', requireAuth, getPendingCorrections);

/**
 * @swagger
 * /api/attendance/corrections/mine:
 *   get:
 *     summary: Get my submitted correction requests (team member)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: All corrections submitted by this team member
 */
router.get('/corrections/mine', requireMember, getMyCorrectionRequests);

/**
 * @swagger
 * /api/attendance/{attendanceId}/correction:
 *   post:
 *     summary: Submit a correction request for an auto-checkout record (team member)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Only works on records where `requiresReview` is true (i.e. auto-checkout happened).
 *       The proposed checkout time must be on the same calendar day and after check-in.
 *       If a previous correction was rejected, this re-submits it.
 *     parameters:
 *       - in: path
 *         name: attendanceId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [proposedCheckOut, reason]
 *             properties:
 *               proposedCheckOut:
 *                 type: string
 *                 format: date-time
 *                 example: "2026-06-24T18:30:00.000Z"
 *                 description: The correct checkout time the member is claiming
 *               reason:
 *                 type: string
 *                 example: "Forgot to check out before leaving at 6:30 PM"
 *     responses:
 *       201:
 *         description: Correction request submitted, pending manager review
 *       400:
 *         description: Validation error (no reporting manager, invalid time, etc.)
 *       409:
 *         description: A pending or approved correction already exists
 */
router.post('/:attendanceId/correction', requireMember, submitCorrection);

/**
 * @swagger
 * /api/attendance/corrections/{correctionId}/approve:
 *   patch:
 *     summary: Approve a correction request (manager or owner)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Updates the attendance record's checkout time and hoursWorked to the
 *       proposed values. Only the assigned reviewer can approve.
 *     parameters:
 *       - in: path
 *         name: correctionId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reviewNote:
 *                 type: string
 *                 example: "Confirmed with team lead"
 *     responses:
 *       200:
 *         description: Correction approved and attendance updated
 *       403:
 *         description: Not the assigned reviewer
 *       409:
 *         description: Request already approved or rejected
 */
router.patch('/corrections/:correctionId/approve', requireAuth, approveCorrection);

/**
 * @swagger
 * /api/attendance/corrections/{correctionId}/reject:
 *   patch:
 *     summary: Reject a correction request (manager or owner)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Rejects the correction. The team member may re-submit after rejection.
 *       Provide a reviewNote explaining the reason for rejection.
 *     parameters:
 *       - in: path
 *         name: correctionId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reviewNote:
 *                 type: string
 *                 example: "Time does not match office access logs"
 *     responses:
 *       200:
 *         description: Correction rejected
 *       403:
 *         description: Not the assigned reviewer
 *       409:
 *         description: Request already approved or rejected
 */
router.patch('/corrections/:correctionId/reject', requireAuth, rejectCorrection);

// ─── Work From Home (WFH) request routes ──────────────────────────────────────

/**
 * @swagger
 * /api/attendance/wfh/settings:
 *   get:
 *     summary: Get the workspace's WFH settings
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: Available to any authenticated workspace user (owner or member).
 *     responses:
 *       200:
 *         description: Current WFH settings
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 wfhSettings:
 *                   type: object
 *                   properties:
 *                     enabled:           { type: boolean }
 *                     maxDaysPerRequest: { type: integer, example: 5 }
 */
router.get('/wfh/settings', requireAuth, getWFHSettings);

/**
 * @swagger
 * /api/attendance/wfh/settings:
 *   put:
 *     summary: Update the workspace's WFH settings (owner only)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               enabled:
 *                 type: boolean
 *                 description: Whether the workspace accepts WFH requests at all
 *               maxDaysPerRequest:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 365
 *                 example: 5
 *                 description: Max working days a member can request in a single WFH request
 *     responses:
 *       200:
 *         description: Settings updated
 *       400:
 *         description: maxDaysPerRequest out of range (must be 1–365)
 */
router.put('/wfh/settings', requireOwnerOrAdminAccess, updateWFHSettings);

/**
 * @swagger
 * /api/attendance/wfh/limits:
 *   get:
 *     summary: List every active member with the WFH "max days per request" that applies to them (owner/Admin)
 *     description: |
 *       `customLimit` is the person's own limit set by an admin (null = they follow the workspace default).
 *       `effectiveLimit` is what is actually enforced when they submit a request.
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: "{ defaultMaxDaysPerRequest, members: [{ _id, name, email, roleName, customLimit, effectiveLimit }] }"
 */
router.get('/wfh/limits', requireOwnerOrAdminAccess, getWFHLimits);

/**
 * @swagger
 * /api/attendance/wfh/limits/{memberId}:
 *   put:
 *     summary: Set (or clear) one person's WFH "max days per request" (owner/Admin)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: memberId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [maxDaysPerRequest]
 *             properties:
 *               maxDaysPerRequest:
 *                 type: integer
 *                 nullable: true
 *                 minimum: 1
 *                 maximum: 365
 *                 description: Whole days, or null to put the person back on the workspace default
 *     responses:
 *       200:
 *         description: Limit updated
 *       400:
 *         description: Not a whole number between 1 and 365 (or null)
 *       404:
 *         description: Team member not found in this workspace
 */
router.put('/wfh/limits/:memberId', requireOwnerOrAdminAccess, setMemberWFHLimit);

/**
 * @swagger
 * /api/attendance/wfh/calendar:
 *   get:
 *     summary: Days that can't be given WFH — weekly-off days and public holidays (owner/Admin)
 *     description: |
 *       Feeds the "Assign WFH" date picker. Uses the same helpers that validate a request, so the picker
 *       never offers a day the server would refuse. `today` is the server's IST date.
 *       `weeklyOffDays` is the workspace default shift's; `memberWeeklyOff` lists ONLY the people whose own shift
 *       has different days off ({ [memberId]: number[] }) — everyone else follows `weeklyOffDays`.
 *       With no `from`/`to` it returns the current IST month through twelve months ahead and echoes the window.
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date, example: "2026-11-01" }
 *         description: Optional — give both from and to, or neither
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date, example: "2026-12-31" }
 *     responses:
 *       200:
 *         description: "{ today, from, to, weeklyOffDays: number[] (0 = Sunday), memberWeeklyOff: { [memberId]: number[] }, holidays: [{ date, name }] }"
 *       400:
 *         description: Missing/invalid dates, or more than 400 days asked for
 */
router.get('/wfh/calendar', requireOwnerOrAdminAccess, getWFHCalendar);

/**
 * @swagger
 * /api/attendance/wfh/assign:
 *   post:
 *     summary: Assign WFH directly to one or more people — created already approved (owner/Admin)
 *     description: |
 *       One request per person, `status: approved`, `isAssigned: true` — nobody has to review it, and when the person
 *       checks in on those days attendance shows WFH. Each person's days are counted by their OWN shift (so
 *       `totalDays` can differ per person — see `assigned[].totalDays`); public holidays are skipped. The
 *       per-request day limit does not apply, and it works even if members' own WFH requests are switched off.
 *       A person who is not an active member, who already has a pending/approved WFH request that clashes, or whose
 *       shift has no working day in the range, is returned in `skipped` and the rest are still assigned (201).
 *       If nobody could be assigned: 409. If NOBODY chosen works any day in the range: 400.
 *       Half-day: `isHalfDay: true` + `halfDayPeriod` on a single day (counts 0.5).
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [memberIds, startDate]
 *             properties:
 *               memberIds: { type: array, items: { type: string }, minItems: 1, maxItems: 200 }
 *               startDate: { type: string, format: date, example: "2026-11-24" }
 *               endDate:   { type: string, format: date, example: "2026-11-25", description: "Defaults to startDate" }
 *               isHalfDay: { type: boolean, default: false }
 *               halfDayPeriod: { type: string, enum: [morning, afternoon] }
 *               reason:    { type: string, description: "Optional note shown to the person; defaults to 'Assigned by <name>'" }
 *     responses:
 *       201:
 *         description: "{ message, assigned: [{ memberId, name, requestId, totalDays }], skipped: [{ memberId, name, reason }], totalDays (the largest) }"
 *       400:
 *         description: Invalid input, past date, or no working days in the range
 *       409:
 *         description: Nobody could be assigned (everyone skipped)
 */
router.post('/wfh/assign', requireOwnerOrAdminAccess, assignWFH);

/**
 * @swagger
 * /api/attendance/wfh/request:
 *   post:
 *     summary: Submit a Work From Home request (team member)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Counts working days between startDate and endDate (inclusive) by the member's OWN shift (its days off),
 *       or the workspace default shift when none is assigned to them; public holidays are skipped too.
 *       Rejected if the workspace has WFH disabled, the range exceeds the person's
 *       max days per request (their own limit if an admin set one, otherwise the
 *       workspace default), or an overlapping pending/approved request already exists.
 *
 *       Half-day: send `isHalfDay: true` and `halfDayPeriod` (morning | afternoon) for a single day —
 *       it counts as 0.5 day. A morning and an afternoon request on the same date can coexist.
 *       There is NO "must have worked N hours first" rule for WFH (unlike an afternoon half-day leave).
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [startDate, reason]
 *             properties:
 *               startDate: { type: string, format: date, example: "2026-08-10" }
 *               endDate:   { type: string, format: date, example: "2026-08-12", description: "Required unless isHalfDay" }
 *               isHalfDay: { type: boolean, default: false }
 *               halfDayPeriod: { type: string, enum: [morning, afternoon], description: "Required when isHalfDay" }
 *               reason:    { type: string, example: "Home internet installation" }
 *     responses:
 *       201:
 *         description: WFH request submitted, pending manager review
 *       400:
 *         description: Validation error (WFH disabled, past date, exceeds max days, no working days)
 *       409:
 *         description: Overlapping WFH request already exists
 */
router.post('/wfh/request', requireWorkspaceUser, submitWFHRequest);

/**
 * @swagger
 * /api/attendance/wfh/my:
 *   get:
 *     summary: Get my WFH requests (team member)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [pending, approved, rejected, cancelled] }
 *     responses:
 *       200:
 *         description: My WFH request history
 */
router.get('/wfh/my', requireWorkspaceUser, getMyWFHRequests);

/**
 * @swagger
 * /api/attendance/wfh/request/{id}:
 *   delete:
 *     summary: Cancel a pending WFH request (team member)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Request cancelled
 *       400:
 *         description: Only pending requests can be cancelled
 *       404:
 *         description: Not found
 */
router.delete('/wfh/request/:id', requireWorkspaceUser, cancelWFHRequest);

/**
 * @swagger
 * /api/attendance/wfh/pending:
 *   get:
 *     summary: List pending WFH requests assigned to me (manager or owner)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Owner sees every pending request in the workspace. A team member sees
 *       only requests where they're the assigned reviewer — unless they hold
 *       team:read permission, in which case they see the full workspace queue too.
 *     responses:
 *       200:
 *         description: Pending WFH requests
 */
router.get('/wfh/pending', requireAuth, getPendingWFHRequests);

/**
 * @swagger
 * /api/attendance/wfh/requests:
 *   get:
 *     summary: All WFH requests in the workspace (owner or team:read member)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [pending, approved, rejected, cancelled] }
 *       - in: query
 *         name: memberId
 *         schema: { type: string }
 *       - in: query
 *         name: month
 *         schema: { type: string, example: "2026-07" }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10 }
 *     responses:
 *       200:
 *         description: Paginated list of WFH requests
 */
router.get('/wfh/requests', requireOwnerOrTeamAccess, getAllWFHRequests);

/**
 * @swagger
 * /api/attendance/wfh/{id}/approve:
 *   patch:
 *     summary: Approve a WFH request (manager or owner)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reviewNote: { type: string }
 *     responses:
 *       200:
 *         description: WFH request approved
 *       403:
 *         description: Not the assigned reviewer
 *       409:
 *         description: Request already approved or rejected
 */
router.patch('/wfh/:id/approve', requireAuth, approveWFHRequest);

/**
 * @swagger
 * /api/attendance/wfh/{id}/reject:
 *   patch:
 *     summary: Reject a WFH request (manager or owner)
 *     tags: [Attendance]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reviewNote: { type: string }
 *     responses:
 *       200:
 *         description: WFH request rejected
 *       403:
 *         description: Not the assigned reviewer
 *       409:
 *         description: Request already approved or rejected
 */
router.patch('/wfh/:id/reject', requireAuth, rejectWFHRequest);

// ─── Geo-fencing ─────────────────────────────────────────────────────────────
router.get('/geofence/settings', requireOwnerOrAdminAccess, getGeoSettings);
router.put('/geofence/settings', requireOwnerOrAdminAccess, updateGeoSettings);
router.put('/geofence/locations/:id', requireOwnerOrAdminAccess, setBranchGeo);
router.get('/geofence/audit', requireOwnerOrAdminAccess, getGeoAudit);
router.get('/geofence/report', requireOwnerOrTeamAccess, getLocationReport);
router.get('/geofence/status', requireWorkspaceUser, getGeoStatus);
router.post('/geofence/verify', requireWorkspaceUser, punchLimiter, verifyLocation);

// ─── WFH request lifecycle ───────────────────────────────────────────────────
// Office assignment: the reporting manager (or the owner / an Admin) picks a person's office.
router.get('/geofence/assignments', requireWorkspaceUser, listOfficeAssignments);
router.put('/geofence/assignments/:memberId', requireWorkspaceUser, assignOffice);

// Saved WFH locations. The owner's and Admins' own are approved at once; other people's need approval.
router.get('/wfh/places', requireWorkspaceUser, listMyPlaces);
router.post('/wfh/places', requireWorkspaceUser, addPlace);
router.delete('/wfh/places/:id', requireWorkspaceUser, removePlace);
router.put('/wfh/places/:id', requireWorkspaceUser, updatePlace);
router.get('/wfh/places/review', requireOwnerOrAdminAccess, listPlacesForReview);
router.get('/wfh/places/history', requireOwnerOrAdminAccess, listPlaceHistory);
router.patch('/wfh/places/:id/review', requireOwnerOrAdminAccess, reviewPlace);
router.get('/wfh/:id/detail', requireAuth, getWFHDetail);
router.patch('/wfh/:id/revoke', requireAuth, revokeWFH);
router.patch('/wfh/:id/cancel-request', requireWorkspaceUser, requestWFHCancellation);
router.patch('/wfh/:id/cancellation', requireAuth, decideWFHCancellation);
router.post('/wfh/:id/attachment/upload-url', requireMember, wfhAttachmentUploadUrl);
router.post('/wfh/:id/attachment/:fileId/confirm', requireMember, wfhAttachmentConfirm);
router.get('/wfh/:id/attachment', requireAuth, wfhAttachmentDownload);

export default router;