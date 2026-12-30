import { Router } from 'express';
import { requireOwner, requireMember, requireAuth, requireOwnerOrTeamAccess, requireOwnerOrAdminAccess } from '../middleware/auth';
import {
  createLeaveType,
  getLeaveTypes,
  updateLeaveType,
  deleteLeaveType,
  getAllRequests,
  getLeaveOverview,
  getAllBalances,
  getMemberLeaveDetail,
  getMyBalance,
  submitLeaveRequest,
  getMyRequests,
  cancelLeaveRequest,
  getPendingRequests,
  approveLeaveRequest,
  rejectLeaveRequest,
  getAutoDeductions,
   getReviewedRequests,
  adjustLeaveBalance,
  getLeaveAdjustments,
} from '../controllers/leave';

const router = Router();

// ─── Admin: Leave Type Management ────────────────────────────────────────────

/**
 * @swagger
 * /api/leaves/types:
 *   post:
 *     summary: Create a leave type (admin)
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, daysPerYear]
 *             properties:
 *               name:          { type: string, example: EL }
 *               description:   { type: string, example: "Earned Leave" }
 *               daysPerYear:   { type: number, example: 12 }
 *               allowRollover: { type: boolean, example: true }
 *               color:         { type: string, example: "#6366f1" }
 *     responses:
 *       201:
 *         description: Leave type created
 *       409:
 *         description: Name already exists in workspace
 */
router.post('/types', requireOwnerOrAdminAccess, createLeaveType);

/**
 * @swagger
 * /api/leaves/types:
 *   get:
 *     summary: List leave types
 *     description: |
 *       Owner → all types (active + inactive), no balance data.
 *       Member → active types only + personal remaining balance for current year.
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: List of leave types
 */
router.get('/types', requireAuth, getLeaveTypes);

/**
 * @swagger
 * /api/leaves/types/{id}:
 *   put:
 *     summary: Update a leave type (admin)
 *     tags: [Leaves]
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
 *               name:          { type: string }
 *               description:   { type: string }
 *               daysPerYear:   { type: number }
 *               allowRollover: { type: boolean }
 *               color:         { type: string }
 *     responses:
 *       200:
 *         description: Leave type updated
 *       404:
 *         description: Not found
 */
router.put('/types/:id', requireOwnerOrAdminAccess, updateLeaveType);

/**
 * @swagger
 * /api/leaves/types/{id}:
 *   delete:
 *     summary: Deactivate a leave type (admin)
 *     description: Sets isActive to false. Existing balances and requests are preserved.
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Leave type deactivated
 *       404:
 *         description: Not found
 */
router.delete('/types/:id', requireOwnerOrAdminAccess, deleteLeaveType);

// ─── Admin: Overview & All Requests ──────────────────────────────────────────

/**
 * @swagger
 * /api/leaves/requests:
 *   get:
 *     summary: All leave requests in workspace (admin)
 *     tags: [Leaves]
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
 *         description: "Format: YYYY-MM"
 *         schema: { type: string, example: "2026-06" }
 *     responses:
 *       200:
 *         description: Leave requests list
 */
router.get('/requests', requireOwnerOrTeamAccess, getAllRequests);

/**
 * @swagger
 * /api/leaves/overview:
 *   get:
 *     summary: Daily leave & attendance overview (admin)
 *     description: |
 *       Returns all team members grouped into:
 *       - **onLeave** — approved leave covering this date
 *       - **present** — checked in (no active leave)
 *       - **absent** — no check-in and no approved leave (unplanned absence)
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: date
 *         description: "Defaults to today. Format: YYYY-MM-DD"
 *         schema: { type: string, example: "2026-06-24" }
 *     responses:
 *       200:
 *         description: Daily overview
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 date:    { type: string }
 *                 summary:
 *                   type: object
 *                   properties:
 *                     total:   { type: number }
 *                     onLeave: { type: number }
 *                     present: { type: number }
 *                     absent:  { type: number }
 *                 onLeave: { type: array }
 *                 present: { type: array }
 *                 absent:  { type: array }
 */
router.get('/overview', requireOwnerOrTeamAccess, getLeaveOverview);

/**
 * @swagger
 * /api/leaves/balances:
 *   get:
 *     summary: Every active member's leave balance by category (admin)
 *     description: |
 *       One row per active team member with, for each leave type, the days
 *       allocated, used, pending approval and remaining. Leave Without Pay is
 *       reported separately (no balance). Used includes approved leave and
 *       automatic Earned Leave deductions.
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: year
 *         description: "Defaults to the current year (IST)"
 *         schema: { type: integer, example: 2026 }
 *       - in: query
 *         name: from
 *         description: "Start of a week / month / custom window (YYYY-MM-DD, IST). Send together with `to` to also get days used inside the window."
 *         schema: { type: string, example: "2026-10-05" }
 *       - in: query
 *         name: to
 *         description: "End of the window, inclusive (YYYY-MM-DD, IST)"
 *         schema: { type: string, example: "2026-10-11" }
 *     responses:
 *       200:
 *         description: Team leave balances
 */
router.get('/balances', requireOwnerOrTeamAccess, getAllBalances);

/**
 * @swagger
 * /api/leaves/member/{memberId}:
 *   get:
 *     summary: One member's full leave history (admin)
 *     description: |
 *       Every leave request of the member inside the window with the exact
 *       working days taken, status, approver and decision time, plus automatic
 *       Earned Leave deductions. Window = `from`/`to`, otherwise the given
 *       `year` (default: current year).
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: memberId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: from
 *         schema: { type: string, example: "2026-10-01" }
 *       - in: query
 *         name: to
 *         schema: { type: string, example: "2026-10-31" }
 *       - in: query
 *         name: year
 *         schema: { type: integer, example: 2026 }
 *     responses:
 *       200:
 *         description: Member leave detail
 *       404:
 *         description: Team member not found
 */
router.get('/member/:memberId', requireOwnerOrTeamAccess, getMemberLeaveDetail);

// ─── Member: Balance & Requests ───────────────────────────────────────────────

/**
 * @swagger
 * /api/leaves/balance:
 *   get:
 *     summary: My leave balance for current year (member)
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Balance breakdown per leave type
 */
router.get('/balance', requireMember, getMyBalance);

/**
 * @swagger
 * /api/leaves/my:
 *   get:
 *     summary: My leave request history (member)
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [pending, approved, rejected, cancelled] }
 *     responses:
 *       200:
 *         description: My leave requests
 */
router.get('/my', requireMember, getMyRequests);

/**
 * @swagger
 * /api/leaves/request:
 *   post:
 *     summary: Submit a leave request (member)
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [startDate, endDate, reason]
 *             properties:
 *               leaveTypeId:   { type: string, description: "Required unless isLWP is true" }
 *               isLWP:         { type: boolean, description: "Leave Without Pay" }
 *               startDate:     { type: string, format: date, example: "2026-07-01" }
 *               endDate:       { type: string, format: date, example: "2026-07-03" }
 *               isHalfDay:     { type: boolean }
 *               halfDayPeriod: { type: string, enum: [morning, afternoon] }
 *               reason:        { type: string }
 *     responses:
 *       201:
 *         description: Leave request submitted, goes to reporting manager
 *       400:
 *         description: Validation error (past date, insufficient balance, no manager, etc.)
 *       409:
 *         description: Overlapping request exists
 */
router.post('/request', requireMember, submitLeaveRequest);

/**
 * @swagger
 * /api/leaves/request/{id}:
 *   delete:
 *     summary: Cancel a pending leave request (member)
 *     tags: [Leaves]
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
router.delete('/request/:id', requireMember, cancelLeaveRequest);

// ─── Manager: Approval Queue ──────────────────────────────────────────────────

/**
 * @swagger
 * /api/leaves/pending:
 *   get:
 *     summary: Pending leave requests assigned to me (owner or manager-member)
 *     description: |
 *       Owner token → requests where the workspace owner is the reviewer.
 *       Member token → requests where this member (manager) is the reviewer.
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Pending requests queue
 */
router.get('/pending', requireAuth, getPendingRequests);

/**
 * @swagger
 * /api/leaves/{id}/approve:
 *   patch:
 *     summary: Approve a leave request (owner or manager-member)
 *     tags: [Leaves]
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
 *         description: Leave approved; balance deducted for non-LWP requests
 *       400:
 *         description: Already reviewed or insufficient balance
 *       404:
 *         description: Not found or not assigned to you
 */
router.patch('/:id/approve', requireAuth, approveLeaveRequest);

/**
 * @swagger
 * /api/leaves/{id}/reject:
 *   patch:
 *     summary: Reject a leave request (owner or manager-member)
 *     tags: [Leaves]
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
 *         description: Leave rejected
 *       400:
 *         description: Already reviewed
 *       404:
 *         description: Not found or not assigned to you
 */
router.patch('/:id/reject', requireAuth, rejectLeaveRequest);

// ─── Admin: Automatic Earned Leave Deductions ────────────────────────────────

/**
 * @swagger
 * /api/leaves/auto-deductions:
 *   get:
 *     summary: Audit log of automatic Earned Leave deductions (admin)
 *     description: |
 *       Lists every automatic deduction applied by the daily job against a
 *       member's Earned Leave balance — either a full day for an unapproved
 *       absence, or a partial day for checking out with fewer hours than the
 *       assigned shift and no approved leave/attendance correction.
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: month
 *         description: "Format: YYYY-MM"
 *         schema: { type: string, example: "2026-07" }
 *       - in: query
 *         name: memberId
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Auto-deduction log
 */
router.get('/auto-deductions', requireOwnerOrAdminAccess, getAutoDeductions);

/**
 * @swagger
 * /api/leaves/reviewed:
 *   get:
 *     summary: My leave review history — requests I've approved or rejected
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Approved/rejected requests reviewed by the caller
 */
router.get('/reviewed', requireAuth, getReviewedRequests);

// ─── Admin: Manual Leave Balance Adjustment ──────────────────────────────────

/**
 * @swagger
 * /api/leaves/adjust:
 *   post:
 *     summary: Manually credit or deduct days of a leave type for a member (admin)
 *     description: |
 *       For one-off corrections or bonus credits — separate from the automatic
 *       monthly Earned Leave accrual and the daily auto-deduction job. Every
 *       call is recorded in the adjustment audit log.
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [teamMemberId, leaveTypeId, days]
 *             properties:
 *               teamMemberId: { type: string }
 *               leaveTypeId:  { type: string }
 *               days:         { type: number, description: "Positive to credit, negative to deduct", example: 2 }
 *               year:         { type: number, description: "Defaults to the current year" }
 *               note:         { type: string, example: "Bonus day for covering weekend shift" }
 *     responses:
 *       200:
 *         description: Balance adjusted
 *       400:
 *         description: Validation error
 *       404:
 *         description: Team member or leave type not found in this workspace
 */
router.post('/adjust', requireOwnerOrAdminAccess, adjustLeaveBalance);

/**
 * @swagger
 * /api/leaves/adjustments:
 *   get:
 *     summary: Audit log of manual leave balance adjustments (admin)
 *     tags: [Leaves]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: memberId
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Adjustment log
 */
router.get('/adjustments', requireOwnerOrAdminAccess, getLeaveAdjustments);

 export default router;