import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import {
  createComment, listComments, updateComment, deleteComment,
  toggleReaction, mentionCandidates, myMentions,
} from '../controllers/comments';
import { commentUploadUrl, commentConfirmUpload } from '../controllers/attachments';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Comments
 *   description: >
 *     ONE polymorphic comment service keyed by (module, entityId). Tasks and
 *     Projects use it now; Leads, Deals, Clients and Support Tickets get
 *     retro-fitted later, replacing the three separate comment implementations
 *     already in this codebase.
 *
 *     Mentions are re-parsed and re-validated SERVER-SIDE from the body on
 *     every write — the client's mentions array is ignored entirely, because
 *     trusting it would let a crafted request notify anyone in any workspace.
 */

/**
 * @swagger
 * /api/comments:
 *   post:
 *     summary: Post a comment
 *     description: >
 *       Mention markup is `@[Display Name](TeamMember:66f1…)`. Threading is one
 *       level deep — a reply to a reply attaches to the same root rather than
 *       nesting forever. Attachments are claimed from files uploaded before the
 *       comment existed; only the uploader can claim their own.
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [module, entityId, body]
 *             properties:
 *               module:   { type: string, enum: [task, project, lead, deal, client, supportTicket] }
 *               entityId: { type: string }
 *               body:     { type: string }
 *               parentCommentId: { type: string }
 *               attachments: { type: array, items: { type: string }, description: FileAsset ids from the comment upload flow }
 *     responses:
 *       201: { description: Created }
 *       404: { description: The record does not exist or is not visible to you }
 *   get:
 *     summary: List comments on a record
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: module,   required: true, schema: { type: string } }
 *       - { in: query, name: entityId, required: true, schema: { type: string } }
 *       - { in: query, name: authorId, schema: { type: string }, description: "id or `me`" }
 *       - { in: query, name: hasAttachments, schema: { type: boolean } }
 *       - { in: query, name: from,  schema: { type: string, format: date } }
 *       - { in: query, name: to,    schema: { type: string, format: date } }
 *       - { in: query, name: q,     schema: { type: string } }
 *       - { in: query, name: sort,  schema: { type: string, enum: [createdAt, '-createdAt'] } }
 *       - { in: query, name: page,  schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 200 } }
 *     responses:
 *       200:
 *         description: >
 *           Without search filters (authorId, hasAttachments, from, to, q) the
 *           pages are THREADS: each root with all its replies, so a reply is
 *           never split from its root. A deleted root that still has replies
 *           comes back in `comments` as a tombstone ({ isDeleted: true,
 *           body: null, replies }). `flat` holds this page's live comments,
 *           `total` counts live comments, `rootTotal` counts threads, and
 *           `pages` counts thread pages. With search filters, plain paging
 *           over the matching comments — use `flat`.
 */
router.post('/', requireAuth, createComment);
router.get('/',  requireAuth, listComments);

/**
 * @swagger
 * /api/comments/mention-candidates:
 *   get:
 *     summary: Mention typeahead
 *     description: >
 *       Scoped to people who can actually see the record — you can't @ someone
 *       into a members-only project they have no access to. Returns the markup
 *       template too, so mention formatting lives in one place rather than
 *       being re-invented per screen.
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q,        schema: { type: string } }
 *       - { in: query, name: module,   schema: { type: string } }
 *       - { in: query, name: entityId, schema: { type: string } }
 *     responses:
 *       200: { description: "{ candidates, markupTemplate }" }
 */
router.get('/mention-candidates', requireAuth, mentionCandidates);

/**
 * @swagger
 * /api/comments/my-mentions:
 *   get:
 *     summary: Comments that mention the caller
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: limit, schema: { type: integer, default: 25 } }]
 *     responses:
 *       200: { description: Recent mentions }
 */
router.get('/my-mentions', requireAuth, myMentions);

/**
 * @swagger
 * /api/comments/upload-url:
 *   post:
 *     summary: Presigned URL for a comment attachment
 *     description: >
 *       A file dragged into a comment box is uploaded BEFORE the comment
 *       exists, so it starts unclaimed and POST /api/comments claims it. The
 *       fileCleanup cron reaps anything never claimed after 7 days — otherwise
 *       the storage quota silently fills with files nobody can see.
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fileName, mimeType, sizeBytes]
 *             properties:
 *               fileName:  { type: string }
 *               mimeType:  { type: string }
 *               sizeBytes: { type: integer }
 *               projectId: { type: string, description: Denormalised onto the file so the project Files tab stays one query }
 *     responses:
 *       201: { description: "{ fileId, uploadUrl }" }
 */
router.post('/upload-url', requireAuth, commentUploadUrl);

/**
 * @swagger
 * /api/comments/upload/{fileId}/confirm:
 *   post:
 *     summary: Confirm a comment attachment upload
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: fileId, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Confirmed but unclaimed until a comment references it }
 */
router.post('/upload/:fileId/confirm', requireAuth, commentConfirmUpload);

/**
 * @swagger
 * /api/comments/{id}:
 *   put:
 *     summary: Edit your own comment
 *     description: Mentions are re-parsed from the new body, so removing an @ removes the person from the mention list.
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [body], properties: { body: { type: string } } }
 *     responses:
 *       200: { description: Updated }
 *       403: { description: Not the author }
 *   delete:
 *     summary: Delete a comment
 *     description: Soft delete, so a thread doesn't lose its shape.
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Deleted }
 */
router.put('/:id',    requireAuth, updateComment);
router.delete('/:id', requireAuth, deleteComment);

/**
 * @swagger
 * /api/comments/{id}/reactions:
 *   post:
 *     summary: Toggle a reaction
 *     tags: [Comments]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [emoji], properties: { emoji: { type: string } } }
 *     responses:
 *       200: { description: "{ reactions, summary, reacted }" }
 */
router.post('/:id/reactions', requireAuth, toggleReaction);

export default router;