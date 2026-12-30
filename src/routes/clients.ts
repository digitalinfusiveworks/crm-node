import { Router } from 'express';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';
import {
  createClient, listClients, getClient, updateClient, updateClientStatus,
  linkLead, addActivity, addComment, updateComment, deleteComment, deleteClient,
} from '../controllers/clients';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Clients
 *   description: >
 *     Client Directory — the single record for a company you do business with.
 *     Created automatically when a Deal is marked Won, or manually by an admin.
 *     Projects, Billing, Quotations, Invoices, and Payments are separate
 *     modules (built later) that will reference a client by clientId — this
 *     module only covers the core client record itself.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     ClientActivity:
 *       type: object
 *       properties:
 *         at:
 *           type: string
 *           format: date-time
 *         text:
 *           type: string
 *           example: Status changed from Active to Inactive on 14 Jun 2026, 09:32 by Tushar
 *         actor:
 *           type: string
 *         type:
 *           type: string
 *           description: Free-form label (created, updated, status_changed, linked, deal_won, note, ...). Not a fixed enum — future modules (Invoices, Projects) will log their own types here.
 *     ClientComment:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         text:
 *           type: string
 *         authorId:
 *           type: string
 *         authorModel:
 *           type: string
 *           enum: [User, TeamMember]
 *         authorName:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *         editedAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *     Client:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         workspaceId:
 *           type: string
 *         companyName:
 *           type: string
 *           example: Northwind Group
 *           description: Display name, stored exactly as entered.
 *         companyNameKey:
 *           type: string
 *           description: Lowercased/normalized — internal only, used for duplicate detection. Not meant for UI display.
 *         legalName:
 *           type: string
 *         industry:
 *           type: string
 *         companySize:
 *           type: string
 *         website:
 *           type: string
 *         linkedIn:
 *           type: string
 *         contactName:
 *           type: string
 *         contactDesignation:
 *           type: string
 *         contactEmail:
 *           type: string
 *         contactPhone:
 *           type: string
 *         accountManagerId:
 *           type: string
 *         accountManagerModel:
 *           type: string
 *           enum: [User, TeamMember]
 *         accountManager:
 *           type: object
 *           properties:
 *             _id:
 *               type: string
 *             name:
 *               type: string
 *             role:
 *               type: string
 *         clientTier:
 *           type: string
 *           enum: [Standard, Premium, Enterprise]
 *         status:
 *           type: string
 *           enum: [Active, Inactive, Churned]
 *         clientSince:
 *           type: string
 *           format: date-time
 *         sourceLeadId:
 *           type: string
 *           nullable: true
 *         sourceDealId:
 *           type: string
 *           nullable: true
 *         tags:
 *           type: array
 *           items:
 *             type: string
 *         notes:
 *           type: string
 *         activity:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/ClientActivity'
 *         comments:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/ClientComment'
 *         lastActivityAt:
 *           type: string
 *           format: date-time
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 */

/**
 * @swagger
 * /api/clients:
 *   post:
 *     summary: Create a client manually
 *     description: >
 *       Runs duplicate detection first — if a non-deleted client already
 *       exists in the workspace with the same normalized company name, the
 *       existing client is returned instead of creating a new one
 *       (`duplicate: true`, HTTP 200). Pass `force: true` to create anyway.
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [companyName]
 *             properties:
 *               companyName:
 *                 type: string
 *                 example: Northwind Group
 *               legalName:
 *                 type: string
 *               industry:
 *                 type: string
 *               companySize:
 *                 type: string
 *               website:
 *                 type: string
 *               linkedIn:
 *                 type: string
 *               contactName:
 *                 type: string
 *               contactDesignation:
 *                 type: string
 *               contactEmail:
 *                 type: string
 *               contactPhone:
 *                 type: string
 *               accountManagerId:
 *                 type: string
 *               accountManagerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               clientTier:
 *                 type: string
 *                 enum: [Standard, Premium, Enterprise]
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *               notes:
 *                 type: string
 *               sourceLeadId:
 *                 type: string
 *                 description: Optionally link an existing Lead as this client's origin.
 *               sourceDealId:
 *                 type: string
 *                 description: |
 *                   Convert a Won deal into this client (the "Convert to client" button).
 *                   The deal must be won and not already converted (409 `alreadyConverted`).
 *                   Get prefill data from GET /api/deals/{id}/client-prefill.
 *               linkToExisting:
 *                 type: boolean
 *                 description: With sourceDealId — if a client with this company name exists, link the deal to it instead of returning the duplicate prompt.
 *               contactWhatsapp:
 *                 type: string
 *                 description: Digits only; send `contactWhatsappCountryIso` with it.
 *               address:
 *                 type: object
 *                 properties: { line1: {type: string}, city: {type: string}, state: {type: string}, postalCode: {type: string} }
 *               preferredLanguage:
 *                 type: string
 *               department:
 *                 type: string
 *               source:
 *                 type: string
 *                 description: Lead source carried over from the originating lead.
 *               commPrefs:
 *                 type: object
 *                 description: preferredContactMethod (Phone/Email/WhatsApp/SMS), bestTimeToContact, emailOptIn, smsOptIn, whatsappOptIn
 *               socialMedia:
 *                 type: object
 *                 description: instagram, linkedin, facebook, youtube
 *               customFields:
 *                 type: array
 *                 description: "[{ key, label, value, section: primary|contact|organisation|communication|social }]"
 *               force:
 *                 type: boolean
 *                 description: Create even if a duplicate company name is found.
 *     responses:
 *       201:
 *         description: Client created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 client:
 *                   $ref: '#/components/schemas/Client'
 *       200:
 *         description: Duplicate found — no client created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 duplicate:
 *                   type: boolean
 *                 existingClient:
 *                   $ref: '#/components/schemas/Client'
 *       400:
 *         description: Validation error
 */
router.post('/', requireAuth, requirePermission('clients', 'write'), createClient);

/**
 * @swagger
 * /api/clients:
 *   get:
 *     summary: List/search the client directory
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *         description: Matches company name, contact name, or contact email
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [Active, Inactive, Churned]
 *       - in: query
 *         name: industry
 *         schema:
 *           type: string
 *       - in: query
 *         name: clientTier
 *         schema:
 *           type: string
 *           enum: [Standard, Premium, Enterprise]
 *       - in: query
 *         name: accountManagerId
 *         schema:
 *           type: string
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           enum: [recent, clientSince, name]
 *     responses:
 *       200:
 *         description: List of clients
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: number
 *                 clients:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Client'
 */
router.get('/', requireAuth, requirePermission('clients', 'read'), listClients);

/**
 * @swagger
 * /api/clients/{id}:
 *   get:
 *     summary: Get a single client, including activity timeline
 *     tags: [Clients]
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
 *         description: Client found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 client:
 *                   $ref: '#/components/schemas/Client'
 *       404:
 *         description: Client not found
 */
router.get('/:id', requireAuth, requirePermission('clients', 'read'), getClient);

/**
 * @swagger
 * /api/clients/{id}:
 *   put:
 *     summary: Update a client's basic details
 *     description: >
 *       If companyName changes, duplicate detection runs against the new
 *       normalized name (excluding this record). Same 200/duplicate response
 *       shape as create; pass force:true to rename past a duplicate warning.
 *     tags: [Clients]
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
 *               companyName:
 *                 type: string
 *               legalName:
 *                 type: string
 *               industry:
 *                 type: string
 *               companySize:
 *                 type: string
 *               website:
 *                 type: string
 *               linkedIn:
 *                 type: string
 *               contactName:
 *                 type: string
 *               contactDesignation:
 *                 type: string
 *               contactEmail:
 *                 type: string
 *               contactPhone:
 *                 type: string
 *               accountManagerId:
 *                 type: string
 *               accountManagerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               clientTier:
 *                 type: string
 *                 enum: [Standard, Premium, Enterprise]
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *               notes:
 *                 type: string
 *               force:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Client updated (or duplicate found — see description)
 *       404:
 *         description: Client not found
 */
router.put('/:id', requireAuth, requirePermission('clients', 'update'), updateClient);

/**
 * @swagger
 * /api/clients/{id}/status:
 *   patch:
 *     summary: Change a client's lifecycle status
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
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
 *             required: [status]
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [Active, Inactive, Churned]
 *     responses:
 *       200:
 *         description: Status updated
 *       400:
 *         description: Invalid status
 *       404:
 *         description: Client not found
 */
router.patch('/:id/status', requireAuth, requirePermission('clients', 'update'), updateClientStatus);

/**
 * @swagger
 * /api/clients/{id}/link-lead:
 *   post:
 *     summary: Link an existing Lead to this client as its source
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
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
 *             required: [leadId]
 *             properties:
 *               leadId:
 *                 type: string
 *     responses:
 *       200:
 *         description: Lead linked
 *       404:
 *         description: Client or lead not found
 */
router.post('/:id/link-lead', requireAuth, requirePermission('clients', 'update'), linkLead);

/**
 * @swagger
 * /api/clients/{id}/activity:
 *   post:
 *     summary: Add a manual note to the client's activity timeline
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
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
 *             required: [text]
 *             properties:
 *               text:
 *                 type: string
 *     responses:
 *       201:
 *         description: Activity added
 *       404:
 *         description: Client not found
 */
router.post('/:id/activity', requireAuth, requirePermission('clients', 'read'), addActivity);

/**
 * @swagger
 * /api/clients/{id}/comments:
 *   post:
 *     summary: Add a comment on a client
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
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
 *             required: [text]
 *             properties:
 *               text:
 *                 type: string
 *     responses:
 *       201:
 *         description: Comment added
 *       404:
 *         description: Client not found
 */
router.post('/:id/comments', requireAuth, requirePermission('clients', 'read'), addComment);

/**
 * @swagger
 * /api/clients/{id}/comments/{commentId}:
 *   put:
 *     summary: Edit a comment (author only)
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [text]
 *             properties:
 *               text:
 *                 type: string
 *     responses:
 *       200:
 *         description: Comment updated
 *       403:
 *         description: Not the comment author
 *       404:
 *         description: Client or comment not found
 *   delete:
 *     summary: Delete a comment (author only)
 *     tags: [Clients]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Comment deleted
 *       403:
 *         description: Not the comment author
 *       404:
 *         description: Client or comment not found
 */
router.put('/:id/comments/:commentId', requireAuth, requirePermission('clients', 'read'), updateComment);
router.delete('/:id/comments/:commentId', requireAuth, requirePermission('clients', 'read'), deleteComment);

/**
 * @swagger
 * /api/clients/{id}:
 *   delete:
 *     summary: Soft-delete a client (owner only)
 *     tags: [Clients]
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
 *         description: Client deleted
 *       404:
 *         description: Client not found
 */
router.delete('/:id', requireOwner, deleteClient);

export default router;