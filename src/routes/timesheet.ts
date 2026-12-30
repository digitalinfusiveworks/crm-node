import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { getTimesheet, createEntry, updateEntry, deleteEntry, submitEntries, getReviewers, reviewSummary, reviewList, decide, exportTimesheet } from '../controllers/timesheet';

// The hand-filled timesheet (Utility module). Independent of Projects. No role permission:
// everyone fills their own; the review routes are limited by the controller.
const router = Router();

/**
 * @swagger
 * /api/timesheet:
 *   get:
 *     summary: The caller's entries for a period (from, to; at most 31 days)
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Add an entry
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/timesheet/export:
 *   get:
 *     summary: The caller's entries as CSV
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/timesheet/submit:
 *   post:
 *     summary: Submit a period for approval
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/timesheet/reviewers:
 *   get:
 *     summary: Who the caller may send their timesheet to
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/timesheet/review:
 *   get:
 *     summary: Entries the caller may review
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   patch:
 *     summary: Approve or send back
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/timesheet/review/summary:
 *   get:
 *     summary: How many entries are waiting
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/timesheet/{id}:
 *   patch:
 *     summary: Edit a draft or sent-back entry
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete a draft or sent-back entry
 *     tags: [Timesheet]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 */
router.get('/', requireAuth, getTimesheet);
router.post('/', requireAuth, createEntry);
router.get('/export', requireAuth, exportTimesheet);
router.get('/reviewers', requireAuth, getReviewers);
router.post('/submit', requireAuth, submitEntries);
router.get('/review', requireAuth, reviewList);
router.get('/review/summary', requireAuth, reviewSummary);
router.patch('/review', requireAuth, decide);
router.patch('/:id', requireAuth, updateEntry);
router.delete('/:id', requireAuth, deleteEntry);

export default router;
