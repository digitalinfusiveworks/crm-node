import { Router } from 'express';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';
import {
  createAppointmentForm, listAppointmentForms, getAppointmentForm, updateAppointmentForm, deleteAppointmentForm,
  togglePublish, duplicateAppointmentForm,
  listFormSlots, addFormSlot, deleteFormSlot, getFormAvailabilityAuth,
  listSubmissions, bulkDeleteSubmissions, deleteSubmission, cancelBooking, rescheduleBooking,
  convertSubmissionToLead, bulkConvertSubmissionsToLeads,
} from '../controllers/appointmentForms';

const router = Router();

// Mount this in your main app file as its own module, e.g.:
//   app.use('/api/appointment-forms', appointmentFormRoutes);
// (auth is applied per-route below via requireAuth, so don't double up with
// requireAuth at the app.use level)
//
// Permission key: uses the existing 'appointments' module (see config/modules.ts)
// rather than a separate 'appointmentForms' key, since this module shares the
// same "Appointments" capability in the product's permission model.

/**
 * @swagger
 * tags:
 *   name: Appointment Forms
 *   description: Standalone booking-form module — build public appointment pages, manage availability, and track bookings
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     AppointmentFormField:
 *       type: object
 *       required: [id, type, label]
 *       properties:
 *         id: { type: string, example: f_1a2b3c4 }
 *         type:
 *           type: string
 *           enum: [text, email, phone, textarea, dropdown, checkbox, radio, date, file, number]
 *         label: { type: string, example: Full name }
 *         placeholder: { type: string }
 *         required: { type: boolean, default: false }
 *         options: { type: array, items: { type: string } }
 *         order: { type: integer }
 *     WeeklyScheduleDay:
 *       type: object
 *       properties:
 *         dayOfWeek: { type: integer, description: "0 = Sunday ... 6 = Saturday" }
 *         startTime: { type: string, example: '09:00' }
 *         endTime: { type: string, example: '17:00' }
 *         enabled: { type: boolean }
 *     AppointmentAvailability:
 *       type: object
 *       properties:
 *         timezone: { type: string, example: Asia/Kolkata }
 *         slotDurationMinutes: { type: integer, example: 30 }
 *         bufferMinutes: { type: integer, example: 10 }
 *         bookingWindowDays: { type: integer, example: 14 }
 *         weeklySchedule:
 *           type: array
 *           items: { $ref: '#/components/schemas/WeeklyScheduleDay' }
 *     AppointmentForm:
 *       type: object
 *       properties:
 *         _id: { type: string }
 *         name: { type: string, example: Consultation Booking }
 *         title: { type: string }
 *         description: { type: string }
 *         status: { type: string, enum: [draft, published] }
 *         availability: { $ref: '#/components/schemas/AppointmentAvailability' }
 *         fields:
 *           type: array
 *           items: { $ref: '#/components/schemas/AppointmentFormField' }
 *     AppointmentSubmission:
 *       type: object
 *       properties:
 *         _id: { type: string }
 *         formId: { type: string }
 *         formName: { type: string }
 *         name: { type: string }
 *         email: { type: string }
 *         bookedSlot:
 *           type: object
 *           properties:
 *             startAt: { type: string, format: date-time }
 *             endAt: { type: string, format: date-time }
 *         cancelled: { type: boolean }
 *         submittedAt: { type: string, format: date-time }
 */

// Submissions (bookings) — mounted before "/:id" so "submissions" isn't parsed as a form id

/**
 * @swagger
 * /api/appointment-forms/submissions:
 *   get:
 *     summary: List bookings across all appointment forms in the workspace
 *     description: Pass ?appointmentFormId= to scope results to a single form. Sorted newest first, filterable by search term and date range, and paginated.
 *     tags: [Appointment Forms]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: appointmentFormId
 *         schema:
 *           type: string
 *         description: Optional — filter bookings to a single appointment form
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Case-insensitive match against booker name, email, or form name
 *       - in: query
 *         name: dateFrom
 *         schema:
 *           type: string
 *           format: date
 *         description: Only bookings on/after this date (inclusive)
 *       - in: query
 *         name: dateTo
 *         schema:
 *           type: string
 *           format: date
 *         description: Only bookings on/before this date (inclusive, end-of-day)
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
 */
router.get('/submissions', requireAuth, requirePermission('appointments', 'read'), listSubmissions);

/**
 * @swagger
 * /api/appointment-forms/submissions/{id}:
 *   delete:
 *     summary: Soft-delete a booking (owner only)
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.delete('/submissions/:id', requireOwner, deleteSubmission);

/**
 * @swagger
 * /api/appointment-forms/submissions/bulk-delete:
 *   post:
 *     summary: Delete several bookings at once (owner only)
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

/**
 * @swagger
 * /api/appointment-forms/submissions/{id}/cancel:
 *   post:
 *     summary: Cancel a booking — releases the slot back into the pool
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/submissions/:id/cancel', requireAuth, requirePermission('appointments', 'update'), cancelBooking);

/**
 * @swagger
 * /api/appointment-forms/submissions/{id}/reschedule:
 *   post:
 *     summary: Move a booking to a new open slot
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/submissions/:id/reschedule', requireAuth, requirePermission('appointments', 'update'), rescheduleBooking);

// Converting a booking creates a Lead — needs both appointmentForms:read and leads:write.
router.post('/submissions/bulk-convert-to-leads', requireAuth, requirePermission('appointments', 'read'), requirePermission('leads', 'write'), bulkConvertSubmissionsToLeads);
router.post('/submissions/:id/convert-to-lead', requireAuth, requirePermission('appointments', 'read'), requirePermission('leads', 'write'), convertSubmissionToLead);

/**
 * @swagger
 * /api/appointment-forms:
 *   post:
 *     summary: Create a new appointment form (starts as draft)
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/', requireAuth, requirePermission('appointments', 'write'), createAppointmentForm);

/**
 * @swagger
 * /api/appointment-forms:
 *   get:
 *     summary: List all appointment forms in the workspace
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/', requireAuth, requirePermission('appointments', 'read'), listAppointmentForms);

/**
 * @swagger
 * /api/appointment-forms/{id}:
 *   get:
 *     summary: Get a single appointment form for editing
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id', requireAuth, requirePermission('appointments', 'read'), getAppointmentForm);

/**
 * @swagger
 * /api/appointment-forms/{id}:
 *   put:
 *     summary: Update an appointment form's name, fields, design, or availability
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.put('/:id', requireAuth, requirePermission('appointments', 'update'), updateAppointmentForm);

/**
 * @swagger
 * /api/appointment-forms/{id}:
 *   delete:
 *     summary: Soft-delete an appointment form and its bookings (owner only)
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.delete('/:id', requireOwner, deleteAppointmentForm);

/**
 * @swagger
 * /api/appointment-forms/{id}/publish:
 *   patch:
 *     summary: Toggle an appointment form between draft and published
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.patch('/:id/publish', requireAuth, requirePermission('appointments', 'update'), togglePublish);

/**
 * @swagger
 * /api/appointment-forms/{id}/duplicate:
 *   post:
 *     summary: Duplicate an appointment form as a new draft
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/duplicate', requireAuth, requirePermission('appointments', 'write'), duplicateAppointmentForm);

/**
 * @swagger
 * /api/appointment-forms/{id}/availability:
 *   get:
 *     summary: Get currently-open slots (used by the Reschedule dialog)
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id/availability', requireAuth, requirePermission('appointments', 'read'), getFormAvailabilityAuth);

/**
 * @swagger
 * /api/appointment-forms/{id}/slots:
 *   get:
 *     summary: List upcoming manually-added one-off slots
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.get('/:id/slots', requireAuth, requirePermission('appointments', 'read'), listFormSlots);

/**
 * @swagger
 * /api/appointment-forms/{id}/slots:
 *   post:
 *     summary: Add a manual one-off slot
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.post('/:id/slots', requireAuth, requirePermission('appointments', 'write'), addFormSlot);

/**
 * @swagger
 * /api/appointment-forms/{id}/slots/{slotId}:
 *   delete:
 *     summary: Delete an unbooked manual slot
 *     tags: [Appointment Forms]
 *     security: [{ BearerAuth: [] }]
 */
router.delete('/:id/slots/:slotId', requireAuth, requirePermission('appointments', 'write'), deleteFormSlot);

export default router;