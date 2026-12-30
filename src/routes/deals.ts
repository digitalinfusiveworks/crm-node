import { Router } from 'express';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';

import {
  createDeal, listDeals, getDeal, updateDeal,
  moveStage, markOutcome, getClientPrefill, markSpam, deleteDeal,
  permanentDeleteDeal, bulkPermanentDelete, bulkDelete, bulkUpdate,
  addComment, updateComment, deleteComment, getLeadHistory
} from '../controllers/deals';
import { setFollowUp, listFollowUps, followUpSummary, listFollowing } from '../controllers/followUps';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Deals
 *   description: Deal pipeline management — create, list, move stage, mark won/lost, spam
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     DealActivity:
 *       type: object
 *       properties:
 *         at:
 *           type: string
 *           format: date-time
 *           description: Exact timestamp the activity occurred
 *         text:
 *           type: string
 *           example: Moved from qual → prop on 14 Jun 2026, 09:32
 *         actor:
 *           type: string
 *           description: Name of the user/team member who performed the action
 *           example: Tushar
 *         type:
 *           type: string
 *           enum: [created, updated, moved, won, lost, spam, note]
 *     ProbabilityFactor:
 *       type: object
 *       properties:
 *         name:
 *           type: string
 *           example: Stage momentum
 *         pts:
 *           type: number
 *           example: 35
 *         desc:
 *           type: string
 *           example: Currently in qual
 *     Deal:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         workspaceId:
 *           type: string
 *         company:
 *           type: string
 *           example: Northwind Group
 *         dealName:
 *           type: string
 *           example: Platform — 250 seats
 *         value:
 *           type: string
 *           example: $54K
 *         stage:
 *           type: string
 *           enum: [lead, qual, prop, neg, won, lost]
 *         segment:
 *           type: string
 *           enum: [Enterprise, Mid-market, SMB]
 *         probability:
 *           type: number
 *           example: 55
 *         probabilityFactors:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/ProbabilityFactor'
 *         ownerId:
 *           type: string
 *         ownerModel:
 *           type: string
 *           enum: [User, TeamMember]
 *         owner:
 *           type: object
 *           properties:
 *             _id:
 *               type: string
 *             name:
 *               type: string
 *             role:
 *               type: string
 *         contactName:
 *           type: string
 *         contactEmail:
 *           type: string
 *         contactWhatsapp:
 *           type: string
 *         address:
 *           type: object
 *           properties:
 *             line1:
 *               type: string
 *             city:
 *               type: string
 *             state:
 *               type: string
 *             postalCode:
 *               type: string
 *         preferredLanguage:
 *           type: string
 *         companyWebsite:
 *           type: string
 *         industry:
 *           type: string
 *         department:
 *           type: string
 *         commPrefs:
 *           type: object
 *           properties:
 *             preferredContactMethod:
 *               type: string
 *               enum: [Phone, Email, WhatsApp, SMS]
 *             bestTimeToContact:
 *               type: string
 *             emailOptIn:
 *               type: boolean
 *             smsOptIn:
 *               type: boolean
 *             whatsappOptIn:
 *               type: boolean
 *         socialMedia:
 *           type: object
 *           properties:
 *             instagram:
 *               type: string
 *             linkedin:
 *               type: string
 *             facebook:
 *               type: string
 *             youtube:
 *               type: string
 *         customFields:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               key:
 *                 type: string
 *               label:
 *                 type: string
 *               value:
 *                 type: string
 *               section:
 *                 type: string
 *                 enum: [primary, contact, organisation, communication, social]
 *         expectedClose:
 *           type: string
 *           format: date
 *         notes:
 *           type: string
 *         fromLeadId:
 *           type: string
 *         daysOpen:
 *           type: number
 *         activity:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/DealActivity'
 *         isSpam:
 *           type: boolean
 *           description: True if this deal has been marked as spam
 *         spammedAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *           description: Timestamp when the deal was marked spam (null if not spam)
 *         createdAt:
 *           type: string
 *           format: date-time
 *           description: Exact date/time the deal was created
 *         updatedAt:
 *           type: string
 *           format: date-time
 *           description: Exact date/time the deal was last updated
 */

/**
 * @swagger
 * /api/deals/bulk/permanent:
 *   delete:
 *     summary: Permanently delete multiple spam-marked deals (owner only)
 *     description: Irreversibly removes the documents from the database. Only deals currently marked as spam (isSpam=true) are eligible — any ids in the list that aren't spam are silently skipped.
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [dealIds]
 *             properties:
 *               dealIds:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Bulk permanent delete complete
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 deletedCount:
 *                   type: integer
 */
router.delete('/bulk/permanent', requireOwner, bulkPermanentDelete);
router.delete('/bulk', requireOwner, bulkDelete);
router.patch('/bulk-update', requireAuth, requirePermission('deals', 'update'), bulkUpdate);

/**
 * @swagger
 * /api/deals/{id}/permanent:
 *   delete:
 *     summary: Permanently delete a single spam-marked deal (owner only)
 *     description: Irreversibly removes the document from the database. Only allowed while the deal is marked as spam (isSpam=true).
 *     tags: [Deals]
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
 *         description: Deal permanently deleted
 *       400:
 *         description: Deal is not marked as spam
 *       404:
 *         description: Deal not found
 */
router.delete('/:id/permanent', requireOwner, permanentDeleteDeal);

/**
 * @swagger
 * /api/deals:
 *   post:
 *     summary: Create a deal
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [company, value]
 *             properties:
 *               company:
 *                 type: string
 *                 example: Acme Corporation
 *               dealName:
 *                 type: string
 *                 example: Platform — 250 seats
 *               value:
 *                 type: string
 *                 example: $50K
 *               segment:
 *                 type: string
 *                 enum: [Enterprise, Mid-market, SMB]
 *               stage:
 *                 type: string
 *                 enum: [lead, qual, prop, neg, won, lost]
 *               ownerId:
 *                 type: string
 *               ownerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               contactName:
 *                 type: string
 *               contactEmail:
 *                 type: string
 *               contactWhatsapp:
 *                 type: string
 *               address:
 *                 type: object
 *               preferredLanguage:
 *                 type: string
 *               companyWebsite:
 *                 type: string
 *               industry:
 *                 type: string
 *               department:
 *                 type: string
 *               commPrefs:
 *                 type: object
 *               socialMedia:
 *                 type: object
 *               customFields:
 *                 type: array
 *               expectedClose:
 *                 type: string
 *                 format: date
 *               notes:
 *                 type: string
 *               fromLeadId:
 *                 type: string
 *     responses:
 *       201:
 *         description: Deal created — createdAt timestamp recorded automatically
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 deal:
 *                   $ref: '#/components/schemas/Deal'
 *       400:
 *         description: Validation error
 */
router.post('/', requireAuth, requirePermission('deals', 'write'), createDeal);

/**
 * @swagger
 * /api/deals:
 *   get:
 *     summary: List deals in the workspace
 *     description: By default, leads marked as spam are excluded. Pass spam=true to view only spam deals.
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: stage
 *         schema:
 *           type: string
 *           enum: [lead, qual, prop, neg, won, lost]
 *       - in: query
 *         name: segment
 *         schema:
 *           type: string
 *           enum: [Enterprise, Mid-market, SMB]
 *       - in: query
 *         name: ownerId
 *         schema:
 *           type: string
 *       - in: query
 *         name: spam
 *         schema:
 *           type: boolean
 *           default: false
 *         description: If true, return ONLY spam-marked deals. If omitted/false, spam deals are hidden.
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Deals list with pipeline totals and All/Spam tab counts (totals exclude spam deals)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: integer
 *                 totalVal:
 *                   type: number
 *                 weighted:
 *                   type: number
 *                 avgDeal:
 *                   type: number
 *                 winRate:
 *                   type: number
 *                 won:
 *                   type: integer
 *                 counts:
 *                   type: object
 *                   properties:
 *                     All:
 *                       type: integer
 *                     Spam:
 *                       type: integer
 *                 deals:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Deal'
 */
router.get('/', requireAuth, requirePermission('deals', 'read'), listDeals);

/**
 * @swagger
 * /api/deals/follow-ups:
 *   get:
 *     summary: List deals whose scheduled follow-up falls in a bucket (Feature 34)
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: bucket
 *         schema: { type: string, enum: [overdue, today, upcoming] }
 *       - in: query
 *         name: days
 *         schema: { type: integer, default: 7 }
 *     responses:
 *       200:
 *         description: Paginated deals in the requested bucket, soonest first
 */
router.get('/follow-ups', requireAuth, requirePermission('deals', 'read'), listFollowUps('deal'));

/**
 * @swagger
 * /api/deals/follow-ups/summary:
 *   get:
 *     summary: Counts of overdue / today / upcoming follow-ups (Feature 34)
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: "{ overdue, today, upcoming }"
 */
router.get('/follow-ups/summary', requireAuth, requirePermission('deals', 'read'), followUpSummary('deal'));
router.get('/follow-ups/following', requireAuth, requirePermission('deals', 'read'), listFollowing('deal'));

/**
 * @swagger
 * /api/deals/{id}:
 *   get:
 *     summary: Get a single deal
 *     tags: [Deals]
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
 *         description: Deal detail
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 deal:
 *                   $ref: '#/components/schemas/Deal'
 *       404:
 *         description: Deal not found
 */
router.get('/:id', requireAuth, requirePermission('deals', 'read'), getDeal);

/**
 * @swagger
 * /api/deals/{id}/lead-history:
 *   get:
 *     summary: Lead chat from before this deal was converted (read-only)
 *     description: |
 *       For a deal created from a lead, returns the lead's comments written up to
 *       the moment of conversion, oldest first. `leadHistory` is null for deals
 *       that were not converted from a lead. Needs deals:read and leads:read.
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Lead comments before conversion
 *       404:
 *         description: Deal not found
 */
router.get('/:id/lead-history', requireAuth, requirePermission('deals', 'read'), requirePermission('leads', 'read'), getLeadHistory);

/**
 * @swagger
 * /api/deals/{id}/follow-up:
 *   patch:
 *     summary: Schedule, reschedule, or clear a deal's follow-up date (Feature 34)
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               followUpDate:
 *                 type: string
 *                 format: date-time
 *                 nullable: true
 *     responses:
 *       200:
 *         description: Updated deal
 *       404:
 *         description: Deal not found
 */
// Anyone who can see a deal may schedule its follow-up (record visibility is checked in the handler).
router.patch('/:id/follow-up', requireAuth, requirePermission('deals', 'read'), setFollowUp('deal'));

/**
 * @swagger
 * /api/deals/{id}:
 *   put:
 *     summary: Update a deal
 *     description: Records exactly which fields changed and who changed them in the activity log, with a precise timestamp.
 *     tags: [Deals]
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
 *               company:
 *                 type: string
 *               dealName:
 *                 type: string
 *               value:
 *                 type: string
 *               segment:
 *                 type: string
 *                 enum: [Enterprise, Mid-market, SMB]
 *               ownerId:
 *                 type: string
 *                 nullable: true
 *               ownerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               contactName:
 *                 type: string
 *               contactEmail:
 *                 type: string
 *               contactWhatsapp:
 *                 type: string
 *               address:
 *                 type: object
 *               preferredLanguage:
 *                 type: string
 *               companyWebsite:
 *                 type: string
 *               industry:
 *                 type: string
 *               department:
 *                 type: string
 *               commPrefs:
 *                 type: object
 *               socialMedia:
 *                 type: object
 *               customFields:
 *                 type: array
 *               expectedClose:
 *                 type: string
 *                 format: date
 *               notes:
 *                 type: string
 *     responses:
 *       200:
 *         description: Deal updated — activity log entry includes actor name and timestamp
 *       404:
 *         description: Deal not found
 */
router.put('/:id', requireAuth, requirePermission('deals', 'update'), updateDeal);

/**
 * @swagger
 * /api/deals/{id}/move-stage:
 *   patch:
 *     summary: Move a deal to a different pipeline stage (drag & drop)
 *     tags: [Deals]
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
 *             required: [stage]
 *             properties:
 *               stage:
 *                 type: string
 *                 enum: [lead, qual, prop, neg, won, lost]
 *     responses:
 *       200:
 *         description: Stage updated — activity entry logged with timestamp and actor
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 deal:
 *                   $ref: '#/components/schemas/Deal'
 *       400:
 *         description: Invalid stage
 *       404:
 *         description: Deal not found
 */
router.patch('/:id/move-stage', requireAuth, requirePermission('deals', 'update'), moveStage);

/**
 * @swagger
 * /api/deals/{id}/outcome/{outcome}:
 *   patch:
 *     summary: Mark a deal as won or lost
 *     tags: [Deals]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: outcome
 *         required: true
 *         schema:
 *           type: string
 *           enum: [won, lost]
 *     responses:
 *       200:
 *         description: Deal marked won/lost — activity entry logged with timestamp
 *       400:
 *         description: Invalid outcome
 *       404:
 *         description: Deal not found
 */
router.patch('/:id/outcome/:outcome', requireAuth, requirePermission('deals', 'update'), markOutcome);

/**
 * @swagger
 * /api/deals/{id}/client-prefill:
 *   get:
 *     tags: [Deals]
 *     summary: Prefill data for "Convert to client" (Won deals only)
 *     description: |
 *       Returns the deal's contact, address, communication preferences, social
 *       profiles and custom fields (plus job title / tags / source from the
 *       originating lead) in the shape of the Add-client form. Open the drawer
 *       with it, then POST /api/clients with `sourceDealId`.
 *       If the deal was already converted, returns `alreadyConverted: true` and the client.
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
 *         description: "{ alreadyConverted: false, prefill } or { alreadyConverted: true, client: { _id, companyName } }"
 *       400:
 *         description: Deal is not won
 *       404:
 *         description: Deal not found
 */
router.get('/:id/client-prefill', requireAuth, requirePermission('deals', 'read'), requirePermission('clients', 'write'), getClientPrefill);

/**
 * @swagger
 * /api/deals/{id}/spam:
 *   patch:
 *     summary: Toggle spam status on a deal
 *     description: Marks a deal as spam, or restores it if already spam. This is the recommended replacement for deleting a deal from the UI — it's reversible and keeps a full activity trail with timestamp and actor.
 *     tags: [Deals]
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
 *         description: Spam status toggled
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: Deal marked as spam
 *                 deal:
 *                   $ref: '#/components/schemas/Deal'
 *       404:
 *         description: Deal not found
 */
router.patch('/:id/spam', requireAuth, requirePermission('deals', 'update'), markSpam);

/**
 * @swagger
 * /api/deals/{id}:
 *   delete:
 *     summary: Soft-delete a deal (owner only)
 *     description: Marks the deal as deleted (isDeleted=true) — hidden from list/search but not removed from the database. Owner-only.
 *     tags: [Deals]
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
 *         description: Deal deleted
 *       404:
 *         description: Deal not found
 */
router.delete('/:id', requireOwner, deleteDeal);
router.post('/:id/comments',              requireAuth, requirePermission('deals', 'read'), addComment);
router.put('/:id/comments/:commentId',    requireAuth, requirePermission('deals', 'read'), updateComment);
router.delete('/:id/comments/:commentId', requireAuth, requirePermission('deals', 'read'), deleteComment);


export default router;