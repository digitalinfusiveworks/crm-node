import { Router } from "express";
import {
  requireAuth,
  requireOwner,
  requirePermission,
  requireOwnerOrAdminAccess,
} from "../middleware/auth";
import {
  createLead,
  listLeads,
  getLead,
  updateLead,
  deleteLead,
  convertToDeal,
  assignOwner,
  addActivity,
  bulkAssign,
  bulkUpdate,
  bulkConvert,
  bulkDelete,
  markSpam,
  addComment,
  updateComment,
  deleteComment,
  permanentDeleteLead,
  bulkPermanentDelete,
  importLeads,
  getDealHistory,
} from "../controllers/leads";
import {
  setFollowUp,
  listFollowUps,
  followUpSummary,
  listFollowing,
} from "../controllers/followUps";
import { getLeadDuplicates, mergeLeads } from "../controllers/leadDuplicates";

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Leads
 *   description: Lead management — create, list, assign, convert, spam
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     LeadActivity:
 *       type: object
 *       properties:
 *         at:
 *           type: string
 *           format: date-time
 *           description: Exact timestamp the activity occurred
 *         text:
 *           type: string
 *           example: Updated status → Qualified on 14 Jun 2026, 09:32
 *         actor:
 *           type: string
 *           description: Name of the user/team member who performed the action
 *           example: Tushar
 *         type:
 *           type: string
 *           enum: [created, updated, assigned, converted, spam, note]
 *     CustomField:
 *       type: object
 *       properties:
 *         key:
 *           type: string
 *         label:
 *           type: string
 *         value:
 *           type: string
 *     Lead:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *         workspaceId:
 *           type: string
 *         name:
 *           type: string
 *           example: Jordan Blake
 *         email:
 *           type: string
 *           example: j.blake@northwind.co
 *         whatsapp:
 *           type: string
 *         title:
 *           type: string
 *         company:
 *           type: string
 *           example: Northwind Group
 *         socialMedia:
 *           type: object
 *           properties:
 *             instagram:
 *               type: string
 *             linkedin:
 *               type: string
 *             facebook:
 *               type: string
 *         status:
 *           type: string
 *           enum: [Assigned, Not Contacted, Attempted to Contact, Contacted, Follow-up Scheduled, Contact in Future, Interested, Pre-Qualified, Qualified, Not Qualified, Duplicate, Junk Lead, Lost Lead, Converted]
 *         source:
 *           type: string
 *           enum: [Website (Organic), Website (Direct), Contact Form, Google Ads, Meta Ads, LinkedIn Ads, YouTube Ads, Facebook, Instagram, LinkedIn, WhatsApp, Chat / Live Chat, SEO (Organic Search), Email Marketing, Cold Call, Cold Email, Business Development, Walk-in Customer, Customer Referral, Employee Referral, Partner Referral, Trade Show / Expo, Seminar / Webinar, Offline Advertisement, Public Relations, Web Research, Purchased Database, Data Import, Online Store, Marketplace, Existing Customer, Other]
 *         value:
 *           type: string
 *           example: $54K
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
 *         assignedToId:
 *           type: string
 *         assignedToModel:
 *           type: string
 *           enum: [User, TeamMember]
 *         assignedTo:
 *           type: object
 *           properties:
 *             _id:
 *               type: string
 *             name:
 *               type: string
 *             role:
 *               type: string
 *         tags:
 *           type: array
 *           items:
 *             type: string
 *         notes:
 *           type: string
 *         customFields:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/CustomField'
 *         activity:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/LeadActivity'
 *         convertedToDeal:
 *           type: boolean
 *         isSpam:
 *           type: boolean
 *           description: True if this lead has been marked as spam (hidden from default list views)
 *         spammedAt:
 *           type: string
 *           format: date-time
 *           nullable: true
 *           description: Timestamp when the lead was marked spam (null if not spam)
 *         lastActivityAt:
 *           type: string
 *           format: date-time
 *         createdAt:
 *           type: string
 *           format: date-time
 *           description: Exact date/time the lead was created
 *         updatedAt:
 *           type: string
 *           format: date-time
 *           description: Exact date/time the lead was last updated (auto-managed by Mongoose timestamps)
 */

/**
 * @swagger
 * /api/leads/bulk-assign:
 *   patch:
 *     summary: Bulk-assign leads to an owner and/or assignee
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [leadIds]
 *             properties:
 *               leadIds:
 *                 type: array
 *                 items:
 *                   type: string
 *               ownerId:
 *                 type: string
 *                 description: null to reset owner to workspace user
 *               ownerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               assignedToId:
 *                 type: string
 *                 nullable: true
 *               assignedToModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *     responses:
 *       200:
 *         description: Bulk assign complete
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 modifiedCount:
 *                   type: integer
 */
router.patch(
  "/bulk-assign",
  requireAuth,
  requirePermission("leads", "update"),
  bulkAssign,
);

/**
 * @swagger
 * /api/leads/bulk:
 *   delete:
 *     summary: Bulk soft-delete leads (owner only)
 *     description: Marks leads as deleted (isDeleted=true) — hidden from list/search but not removed from the database. Owner-only.
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [leadIds]
 *             properties:
 *               leadIds:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Bulk delete complete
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
router.delete("/bulk", requireOwner, bulkDelete);

// Set status and/or temperature on the selected leads.
router.patch("/bulk-update", requireAuth, requirePermission("leads", "update"), bulkUpdate);
// Same permissions as converting one lead.
router.post("/bulk-convert", requireAuth, requirePermission("leads", "update"), requirePermission("deals", "write"), bulkConvert);

/**
 * @swagger
 * /api/leads/bulk/permanent:
 *   delete:
 *     summary: Permanently delete multiple spam-marked leads (owner only)
 *     description: Irreversibly removes the documents from the database. Only leads currently marked as spam (isSpam=true) are eligible — any ids in the list that aren't spam are silently skipped.
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [leadIds]
 *             properties:
 *               leadIds:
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
router.delete("/bulk/permanent", requireOwner, bulkPermanentDelete);

/**
 * @swagger
 * /api/leads/{id}/permanent:
 *   delete:
 *     summary: Permanently delete a single spam-marked lead (owner only)
 *     description: Irreversibly removes the document from the database. Only allowed while the lead is marked as spam (isSpam=true).
 *     tags: [Leads]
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
 *         description: Lead permanently deleted
 *       400:
 *         description: Lead is not marked as spam
 *       404:
 *         description: Lead not found
 */
router.delete("/:id/permanent", requireOwner, permanentDeleteLead);

/**
 * @swagger
 * /api/leads:
 *   post:
 *     summary: Create a lead
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *                 example: Jordan Blake
 *               email:
 *                 type: string
 *                 format: email
 *               whatsapp:
 *                 type: string
 *               title:
 *                 type: string
 *                 example: VP of Sales
 *               company:
 *                 type: string
 *                 example: Northwind Group
 *               status:
 *                 type: string
 *                 enum: [Assigned, Not Contacted, Attempted to Contact, Contacted, Follow-up Scheduled, Contact in Future, Interested, Pre-Qualified, Qualified, Not Qualified, Duplicate, Junk Lead, Lost Lead, Converted]
 *                 default: Assigned
 *               source:
 *                 type: string
 *                 enum: [Website (Organic), Website (Direct), Contact Form, Google Ads, Meta Ads, LinkedIn Ads, YouTube Ads, Facebook, Instagram, LinkedIn, WhatsApp, Chat / Live Chat, SEO (Organic Search), Email Marketing, Cold Call, Cold Email, Business Development, Walk-in Customer, Customer Referral, Employee Referral, Partner Referral, Trade Show / Expo, Seminar / Webinar, Offline Advertisement, Public Relations, Web Research, Purchased Database, Data Import, Online Store, Marketplace, Existing Customer, Other]
 *               value:
 *                 type: string
 *                 example: $54K
 *               ownerId:
 *                 type: string
 *               ownerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               ownerName:
 *                 type: string
 *                 description: Alternative to ownerId — resolves by name within the workspace
 *               assignedToId:
 *                 type: string
 *               assignedToModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               assignedToName:
 *                 type: string
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *               notes:
 *                 type: string
 *               customFields:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/CustomField'
 *     responses:
 *       201:
 *         description: Lead created — createdAt timestamp recorded automatically
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 lead:
 *                   $ref: '#/components/schemas/Lead'
 *       400:
 *         description: Validation error
 */
router.post("/", requireAuth, requirePermission("leads", "write"), createLead);
router.post(
  "/import",
  requireAuth,
  requirePermission("leads", "write"),
  importLeads,
);

/**
 * @swagger
 * /api/leads:
 *   get:
 *     summary: List leads in the workspace
 *     description: By default, leads marked as spam are excluded. Pass spam=true to view only spam leads.
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [Assigned, Not Contacted, Attempted to Contact, Contacted, Follow-up Scheduled, Contact in Future, Interested, Pre-Qualified, Qualified, Not Qualified, Duplicate, Junk Lead, Lost Lead, Converted]
 *       - in: query
 *         name: source
 *         schema:
 *           type: string
 *       - in: query
 *         name: ownerId
 *         schema:
 *           type: string
 *       - in: query
 *         name: ownerModel
 *         schema:
 *           type: string
 *           enum: [User, TeamMember]
 *       - in: query
 *         name: assignedToId
 *         schema:
 *           type: string
 *       - in: query
 *         name: assignedToModel
 *         schema:
 *           type: string
 *           enum: [User, TeamMember]
 *       - in: query
 *         name: enterprise
 *         schema:
 *           type: boolean
 *       - in: query
 *         name: stale
 *         schema:
 *           type: boolean
 *       - in: query
 *         name: spam
 *         schema:
 *           type: boolean
 *           default: false
 *         description: If true, return ONLY spam-marked leads. If omitted/false, spam leads are hidden.
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *     responses:
 *       200:
 *         description: Leads list with pagination and counts (counts exclude spam)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: integer
 *                 page:
 *                   type: integer
 *                 limit:
 *                   type: integer
 *                 counts:
 *                   type: object
 *                   description: "All + Spam plus a count per LEAD_STATUS_OPTIONS value (Assigned, Not Contacted, Attempted to Contact, Contacted, Follow-up Scheduled, Contact in Future, Interested, Pre-Qualified, Qualified, Not Qualified, Duplicate, Junk Lead, Lost Lead, Converted)"
 *                   additionalProperties:
 *                     type: integer
 *                 leads:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Lead'
 */
router.get("/", requireAuth, requirePermission("leads", "read"), listLeads);

/**
 * @swagger
 * /api/leads/follow-ups:
 *   get:
 *     summary: List leads whose scheduled follow-up falls in a bucket (Feature 34)
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: bucket
 *         schema: { type: string, enum: [overdue, today, upcoming] }
 *       - in: query
 *         name: days
 *         schema: { type: integer, default: 7 }
 *         description: Only used when bucket=upcoming — how many days ahead to include.
 *     responses:
 *       200:
 *         description: Paginated leads in the requested bucket, soonest first
 */
router.get(
  "/follow-ups",
  requireAuth,
  requirePermission("leads", "read"),
  listFollowUps("lead"),
);

/**
 * @swagger
 * /api/leads/follow-ups/summary:
 *   get:
 *     summary: Counts of overdue / today / upcoming follow-ups (Feature 34)
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: "{ overdue, today, upcoming }"
 */
router.get(
  "/follow-ups/summary",
  requireAuth,
  requirePermission("leads", "read"),
  followUpSummary("lead"),
);

router.get(
  "/follow-ups/following",
  requireAuth,
  requirePermission("leads", "read"),
  listFollowing("lead"),
);

/**
 * @swagger
 * /api/leads/duplicates:
 *   get:
 *     summary: Detect groups of likely-duplicate leads by email, phone, or name+company (Feature 33)
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Array of duplicate clusters, each with a reason and the matching leads
 */
router.get(
  "/duplicates",
  requireAuth,
  requirePermission("leads", "read"),
  getLeadDuplicates,
);

/**
 * @swagger
 * /api/leads/merge:
 *   post:
 *     summary: Merge one or more duplicate leads into a single primary lead (Feature 33)
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [primaryLeadId, duplicateLeadIds]
 *             properties:
 *               primaryLeadId: { type: string }
 *               duplicateLeadIds: { type: array, items: { type: string } }
 *     responses:
 *       200:
 *         description: The merged primary lead
 */
router.post("/merge", requireOwnerOrAdminAccess, mergeLeads);

/**
 * @swagger
 * /api/leads/{id}:
 *   get:
 *     summary: Get a single lead
 *     tags: [Leads]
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
 *         description: Lead detail
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 lead:
 *                   $ref: '#/components/schemas/Lead'
 *       404:
 *         description: Lead not found
 */
router.get("/:id", requireAuth, requirePermission("leads", "read"), getLead);

/**
 * @swagger
 * /api/leads/{id}/deal-history:
 *   get:
 *     summary: Comments on the deal this lead was converted into (read-only)
 *     description: >
 *       Lets the lead screen show one shared conversation with its deal.
 *       Returns { dealHistory: null } if the lead is not converted, or the
 *       caller cannot see the deal (needs deals:read).
 *     tags: [Leads]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: "{ dealHistory: { dealId, dealName, convertedAt, comments[] } | null }"
 *       404:
 *         description: Lead not found
 */
router.get("/:id/deal-history", requireAuth, requirePermission("leads", "read"), getDealHistory);

/**
 * @swagger
 * /api/leads/{id}/follow-up:
 *   patch:
 *     summary: Schedule, reschedule, or clear a lead's follow-up date (Feature 34)
 *     tags: [Leads]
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
 *                 example: "2026-09-15T10:00:00.000Z"
 *     responses:
 *       200:
 *         description: Updated lead
 *       404:
 *         description: Lead not found
 */
router.patch(
  "/:id/follow-up",
  requireAuth,
  // Anyone who can see a lead may schedule its follow-up (record visibility is checked in the handler).
  requirePermission("leads", "read"),
  setFollowUp("lead"),
);

/**
 * @swagger
 * /api/leads/{id}:
 *   put:
 *     summary: Update a lead
 *     description: Records exactly which fields changed and who changed them in the activity log, with a precise timestamp.
 *     tags: [Leads]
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
 *               email:
 *                 type: string
 *               whatsapp:
 *                 type: string
 *               title:
 *                 type: string
 *               company:
 *                 type: string
 *               status:
 *                 type: string
 *                 enum: [Assigned, Not Contacted, Attempted to Contact, Contacted, Follow-up Scheduled, Contact in Future, Interested, Pre-Qualified, Qualified, Not Qualified, Duplicate, Junk Lead, Lost Lead, Converted]
 *               source:
 *                 type: string
 *               value:
 *                 type: string
 *               ownerId:
 *                 type: string
 *                 nullable: true
 *               ownerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               ownerName:
 *                 type: string
 *               assignedToId:
 *                 type: string
 *                 nullable: true
 *               assignedToModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               assignedToName:
 *                 type: string
 *                 nullable: true
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *               notes:
 *                 type: string
 *               customFields:
 *                 type: array
 *                 items:
 *                   $ref: '#/components/schemas/CustomField'
 *     responses:
 *       200:
 *         description: Lead updated — activity log entry includes actor name and timestamp
 *       404:
 *         description: Lead not found
 */
router.put(
  "/:id",
  requireAuth,
  requirePermission("leads", "update"),
  updateLead,
);

/**
 * @swagger
 * /api/leads/{id}:
 *   delete:
 *     summary: Soft-delete a single lead (owner only)
 *     description: Marks the lead as deleted (isDeleted=true) — hidden from list/search but not removed from the database. Owner-only.
 *     tags: [Leads]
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
 *         description: Lead deleted
 *       404:
 *         description: Lead not found
 */
router.delete("/:id", requireOwner, deleteLead);

/**
 * @swagger
 * /api/leads/{id}/spam:
 *   patch:
 *     summary: Toggle spam status on a lead
 *     description: Marks a lead as spam (hides it from default list views) or, if already spam, restores it. This is the recommended replacement for deleting a lead from the UI — it's reversible and keeps a full activity trail with timestamp and actor.
 *     tags: [Leads]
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
 *                   example: Lead marked as spam
 *                 lead:
 *                   $ref: '#/components/schemas/Lead'
 *       404:
 *         description: Lead not found
 */
router.patch(
  "/:id/spam",
  requireAuth,
  requirePermission("leads", "update"),
  markSpam,
);

/**
 * @swagger
 * /api/leads/{id}/convert:
 *   post:
 *     summary: Convert a lead to a deal
 *     tags: [Leads]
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
 *         description: Lead converted — both lead and new deal carry timestamped activity entries
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 deal:
 *                   type: object
 *                 dealSkeleton:
 *                   type: object
 *                   properties:
 *                     company:
 *                       type: string
 *                     contact:
 *                       type: string
 *                 lead:
 *                   $ref: '#/components/schemas/Lead'
 *       404:
 *         description: Lead not found
 *       409:
 *         description: Already converted
 */
router.post(
  "/:id/convert",
  requireAuth,
  requirePermission("leads", "update"),
  requirePermission("deals", "write"),
  convertToDeal,
);

/**
 * @swagger
 * /api/leads/{id}/assign:
 *   patch:
 *     summary: Assign or unassign a lead owner and/or assignee
 *     tags: [Leads]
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
 *             properties:
 *               ownerId:
 *                 type: string
 *                 nullable: true
 *               ownerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *               assignedToId:
 *                 type: string
 *                 nullable: true
 *               assignedToModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *     responses:
 *       200:
 *         description: Owner/assignee updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 lead:
 *                   $ref: '#/components/schemas/Lead'
 *                 owner:
 *                   type: object
 *                 assignedTo:
 *                   type: object
 *       404:
 *         description: Lead not found
 */
router.patch(
  "/:id/assign",
  requireAuth,
  requirePermission("leads", "update"),
  assignOwner,
);

/**
 * @swagger
 * /api/leads/{id}/activity:
 *   post:
 *     summary: Add an activity note to a lead
 *     tags: [Leads]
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
 *                 example: Left voicemail — follow up tomorrow
 *     responses:
 *       201:
 *         description: Activity entry added, with actor name and timestamp
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                 activity:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/LeadActivity'
 *       404:
 *         description: Lead not found
 */
router.post(
  "/:id/activity",
  requireAuth,
  requirePermission("leads", "read"),
  addActivity,
);
router.post(
  "/:id/comments",
  requireAuth,
  requirePermission("leads", "read"),
  addComment,
);
router.put(
  "/:id/comments/:commentId",
  requireAuth,
  requirePermission("leads", "read"),
  updateComment,
);
router.delete(
  "/:id/comments/:commentId",
  requireAuth,
  requirePermission("leads", "read"),
  deleteComment,
);
export default router;