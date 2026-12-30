import { Router } from 'express';
import { getPublicAppointmentForm, getPublicFormSlots, submitPublic } from '../controllers/appointmentForms';

// Mount with NO auth middleware, e.g.:
//   app.use('/api/public/appointment-forms', publicAppointmentFormsRouter);
//
// Powers the public booking page and any iframe embed on a customer's website.

import { appointmentFormGate } from '../middleware/publicSwitch';

const router = Router();

/**
 * @swagger
 * /api/public/appointment-forms/{id}:
 *   get:
 *     summary: Fetch a published appointment form's config for rendering (also counts a view)
 *     tags: [Public Appointment Forms]
 */
router.get('/:id', appointmentFormGate, getPublicAppointmentForm);

/**
 * @swagger
 * /api/public/appointment-forms/{id}/slots:
 *   get:
 *     summary: Get open bookable time slots for a published appointment form
 *     tags: [Public Appointment Forms]
 */
router.get('/:id/slots', appointmentFormGate, getPublicFormSlots);

/**
 * @swagger
 * /api/public/appointment-forms/{id}/submit:
 *   post:
 *     summary: Book a slot. req.body.selectedSlot is required.
 *     tags: [Public Appointment Forms]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [data, selectedSlot]
 *             properties:
 *               data: { type: object, additionalProperties: { type: string } }
 *               source: { type: string }
 *               utmSource: { type: string }
 *               utmMedium: { type: string }
 *               utmCampaign: { type: string }
 *               selectedSlot:
 *                 type: object
 *                 properties:
 *                   startAt: { type: string, format: date-time }
 *                   endAt: { type: string, format: date-time }
 *                   source: { type: string, enum: [manual, recurring] }
 *                   slotId: { type: string, description: Present only when source is "manual" }
 *     responses:
 *       201: { description: Booked }
 *       400: { description: Missing required fields, or no slot selected }
 *       409: { description: The selected slot was just booked by someone else }
 */
router.post('/:id/submit', appointmentFormGate, submitPublic);

export default router;