import { Router } from 'express';
import { getPublicForm, submitPublic } from '../controllers/forms';

import { websiteFormGate } from '../middleware/publicSwitch';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Public Forms
 *   description: Unauthenticated endpoints used by the embed snippet on external websites
 */

/**
 * @swagger
 * /api/public/forms/{id}:
 *   get:
 *     summary: Fetch a published form's field config, for embedding on any website
 *     description: No authentication required. Also increments the form's view counter. Only exposes fields/design needed to render the form — never workspaceId, creator, or stats.
 *     tags: [Public Forms]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Public form config
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 form:
 *                   type: object
 *                   properties:
 *                     _id:
 *                       type: string
 *                     name:
 *                       type: string
 *                     description:
 *                       type: string
 *                     fields:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/FormField'
 *                     design:
 *                       $ref: '#/components/schemas/FormDesign'
 *       404:
 *         description: Form not found, or not published
 */
router.get('/:id', websiteFormGate, getPublicForm);

/**
 * @swagger
 * /api/public/forms/{id}/submit:
 *   post:
 *     summary: Submit a published form from any embedding website
 *     description: No authentication required. Validates that all required fields are present, then stores the submission and increments the form's submission counter.
 *     tags: [Public Forms]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [data]
 *             properties:
 *               data:
 *                 type: object
 *                 description: Submitted values, keyed by field id
 *                 additionalProperties:
 *                   type: string
 *                 example:
 *                   f_1a2b3c4: Jordan Blake
 *                   f_9z8y7x6: j.blake@northwind.co
 *               source:
 *                 type: string
 *                 description: Path on the embedding site where the form was submitted
 *                 example: /pricing
 *               utmSource:
 *                 type: string
 *                 example: linkedin
 *               utmMedium:
 *                 type: string
 *               utmCampaign:
 *                 type: string
 *     responses:
 *       201:
 *         description: Submission stored
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 successMessage:
 *                   type: string
 *                   description: Form's configured post-submit message, for the embed to display
 *       400:
 *         description: Missing submission data, or a required field is empty
 *       404:
 *         description: Form not found, or not published
 */
router.post('/:id/submit', websiteFormGate, submitPublic);

export default router;