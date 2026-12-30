import { Router } from 'express';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';
import {
  createForm, listForms, getForm, updateForm, deleteForm,
  togglePublish, duplicateForm,
  listSubmissions, bulkDeleteSubmissions, deleteSubmission,
  bulkConvertSubmissionsToLeads, convertSubmissionToLead
} from '../controllers/forms';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Forms
 *   description: Website form builder — create dynamic forms, publish, and view captured submissions
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     FormField:
 *       type: object
 *       required: [id, type, label]
 *       properties:
 *         id:
 *           type: string
 *           description: Client-generated field id, stable across edits (auto-filled if omitted)
 *           example: f_1a2b3c4
 *         type:
 *           type: string
 *           enum: [text, email, phone, textarea, dropdown, checkbox, radio, date, file, number]
 *         label:
 *           type: string
 *           example: Full name
 *         placeholder:
 *           type: string
 *           example: Jordan Blake
 *         required:
 *           type: boolean
 *           default: false
 *         options:
 *           type: array
 *           items:
 *             type: string
 *           description: Choices for dropdown / radio / checkbox fields
 *           example: [Sales, Support, Billing]
 *         order:
 *           type: integer
 *           description: Display position on the form (auto-assigned if omitted)
 *     FormDesign:
 *       type: object
 *       properties:
 *         primaryColor:
 *           type: string
 *           example: '#6d54f4'
 *         submitButtonText:
 *           type: string
 *           example: Submit
 *         successMessage:
 *           type: string
 *           example: Thanks! We received your submission.
 *     FormStats:
 *       type: object
 *       properties:
 *         views:
 *           type: integer
 *         submissions:
 *           type: integer
 *         conversionRate:
 *           type: number
 *           description: submissions / views * 100, rounded to 1 decimal
 *           example: 7.5
 *     Form:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         name:
 *           type: string
 *           example: Demo Request Form
 *         description:
 *           type: string
 *         status:
 *           type: string
 *           enum: [draft, published]
 *         fields:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/FormField'
 *         design:
 *           $ref: '#/components/schemas/FormDesign'
 *         stats:
 *           $ref: '#/components/schemas/FormStats'
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 *     FormSubmission:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         formId:
 *           type: string
 *         formName:
 *           type: string
 *         name:
 *           type: string
 *           description: Value of the form's first text-type field, if any
 *         email:
 *           type: string
 *           description: Value of the form's email-type field, if any
 *         data:
 *           type: object
 *           description: Raw submission data, keyed by field id
 *           additionalProperties:
 *             type: string
 *         source:
 *           type: string
 *           example: /pricing
 *         utmSource:
 *           type: string
 *           example: linkedin
 *         submittedAt:
 *           type: string
 *           format: date-time
 */

// Submissions — mounted before "/:id" so "submissions" isn't parsed as a form id

/**
 * @swagger
 * /api/forms/submissions:
 *   get:
 *     summary: List submissions across all forms in the workspace
 *     description: Pass ?formId= to scope results to a single form. Sorted newest first, filterable by search term and date range, and paginated.
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: formId
 *         schema:
 *           type: string
 *         description: Optional — filter submissions to a single form
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Case-insensitive match against submitter name, email, or form name
 *       - in: query
 *         name: dateFrom
 *         schema:
 *           type: string
 *           format: date
 *         description: Only submissions on/after this date (inclusive)
 *       - in: query
 *         name: dateTo
 *         schema:
 *           type: string
 *           format: date
 *         description: Only submissions on/before this date (inclusive, end-of-day)
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *         description: Max 100
 *     responses:
 *       200:
 *         description: Submissions list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 submissions:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/FormSubmission'
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     page: { type: integer }
 *                     limit: { type: integer }
 *                     total: { type: integer }
 *                     pages: { type: integer }
 */
router.get('/submissions', requireAuth, requirePermission('forms', 'read'), listSubmissions);

/**
 * @swagger
 * /api/forms/submissions/{id}:
 *   delete:
 *     summary: Soft-delete a single submission (owner only)
 *     description: Marks the submission as deleted (isDeleted=true) and decrements the parent form's stats.submissions counter. Not removed from the database.
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Submission deleted
 *       404:
 *         description: Submission not found
 */
router.delete('/submissions/:id', requireOwner, deleteSubmission);

/**
 * @swagger
 * /api/forms/submissions/bulk-delete:
 *   post:
 *     summary: Delete several submissions at once (owner only)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               submissionIds: { type: array, items: { type: string }, maxItems: 500 }
 *     responses:
 *       200: { description: "{ deleted, deletedIds }" }
 *       400: { description: No valid ids }
 */
router.post('/submissions/bulk-delete', requireOwner, bulkDeleteSubmissions);

// Converting a submission creates a Lead, so this needs both forms:read (you
// have to be able to see the submission) and leads:write (you're creating a
// new record in a different module) — matches the same cross-module gate
// used for Lead → Deal conversion.
router.post('/submissions/bulk-convert-to-leads', requireAuth, requirePermission('forms', 'read'), requirePermission('leads', 'write'), bulkConvertSubmissionsToLeads);
router.post('/submissions/:id/convert-to-lead', requireAuth, requirePermission('forms', 'read'), requirePermission('leads', 'write'), convertSubmissionToLead);

/**
 * @swagger
 * /api/forms:
 *   post:
 *     summary: Create a new form (starts as draft)
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 example: Demo Request Form
 *               description:
 *                 type: string
 *               fields:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/FormField'
 *     responses:
 *       201:
 *         description: Form created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 form:
 *                   $ref: '#/components/schemas/Form'
 *       500:
 *         description: Failed to create form
 */
router.post('/', requireAuth, requirePermission('forms', 'write'), createForm);

/**
 * @swagger
 * /api/forms:
 *   get:
 *     summary: List all forms in the workspace, with view/submission stats
 *     description: Sorted by most recently updated first.
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Forms list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: integer
 *                 forms:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Form'
 */
router.get('/', requireAuth, requirePermission('forms', 'read'), listForms);

/**
 * @swagger
 * /api/forms/{id}:
 *   get:
 *     summary: Get a single form (full field config) for editing
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Form detail
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 form:
 *                   $ref: '#/components/schemas/Form'
 *       404:
 *         description: Form not found
 */
router.get('/:id', requireAuth, requirePermission('forms', 'read'), getForm);

/**
 * @swagger
 * /api/forms/{id}:
 *   put:
 *     summary: Update a form's name, description, fields, or design
 *     description: Only the fields present in the request body are changed — omit a key to leave it untouched.
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               fields:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/FormField'
 *               design:
 *                 $ref: '#/components/schemas/FormDesign'
 *     responses:
 *       200:
 *         description: Form updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 form:
 *                   $ref: '#/components/schemas/Form'
 *       404:
 *         description: Form not found
 */
router.put('/:id', requireAuth, requirePermission('forms', 'update'), updateForm);

/**
 * @swagger
 * /api/forms/{id}:
 *   delete:
 *     summary: Soft-delete a form and its submissions (owner only)
 *     description: Marks the form and its submissions as deleted (isDeleted=true) — hidden from list/embed but not removed from the database.
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Form deleted
 *       404:
 *         description: Form not found
 */
router.delete('/:id', requireOwner, deleteForm);

/**
 * @swagger
 * /api/forms/{id}/publish:
 *   patch:
 *     summary: Toggle a form between draft and published
 *     description: Publishing is blocked if the form has no fields yet.
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Status toggled
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 form:
 *                   $ref: '#/components/schemas/Form'
 *       400:
 *         description: Cannot publish a form with no fields
 *       404:
 *         description: Form not found
 */
router.patch('/:id/publish', requireAuth, requirePermission('forms', 'update'), togglePublish);

/**
 * @swagger
 * /api/forms/{id}/duplicate:
 *   post:
 *     summary: Duplicate a form as a new draft
 *     description: Copies name (suffixed " (copy)"), description, fields, and design. Stats reset to zero.
 *     tags: [Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       201:
 *         description: Duplicate created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 form:
 *                   $ref: '#/components/schemas/Form'
 *       404:
 *         description: Form not found
 */
router.post('/:id/duplicate', requireAuth, requirePermission('forms', 'write'), duplicateForm);


export default router;