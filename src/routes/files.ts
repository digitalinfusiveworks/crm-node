import { Router } from 'express';
import { requireWorkspaceUser } from '../middleware/auth';
import {
  requestUploadUrl,
  confirmUpload,
  listFiles,
  getDownloadUrl,
  deleteFile,
} from '../controllers/files';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Files
 *   description: >
 *     Generic S3-backed file storage. The bucket stays fully private —
 *     clients upload/download directly against S3 using short-lived
 *     presigned URLs minted here, Express never proxies the file body.
 *     Flow: POST /upload-url → PUT the file to the returned uploadUrl →
 *     POST /:id/confirm → use GET /:id/url whenever a fresh download link
 *     is needed (they expire).
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     FileAsset:
 *       type: object
 *       properties:
 *         _id: { type: string }
 *         workspaceId: { type: string }
 *         module:
 *           type: string
 *           enum: [avatar, companyLogo, blogCoverImage, supportTicketAttachment, clientDocument, formSubmissionFile, generic]
 *         entityId: { type: string, nullable: true }
 *         originalName: { type: string }
 *         mimeType: { type: string }
 *         sizeBytes: { type: number }
 *         status:
 *           type: string
 *           enum: [pending, confirmed, deleted]
 *         createdAt: { type: string, format: date-time }
 */

/**
 * @swagger
 * /api/files/upload-url:
 *   post:
 *     summary: Request a presigned URL to upload a new file
 *     tags: [Files]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [module, fileName, mimeType, sizeBytes]
 *             properties:
 *               module:
 *                 type: string
 *                 enum: [avatar, companyLogo, blogCoverImage, supportTicketAttachment, clientDocument, formSubmissionFile, generic]
 *               entityId:
 *                 type: string
 *                 description: Optional id of the record this file belongs to (e.g. a ticket or client id)
 *               fileName: { type: string, example: contract.pdf }
 *               mimeType: { type: string, example: application/pdf }
 *               sizeBytes: { type: number, example: 204800 }
 *     responses:
 *       201:
 *         description: Presigned upload URL issued
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 fileId: { type: string }
 *                 uploadUrl: { type: string }
 *                 key: { type: string }
 *                 expiresIn: { type: number, example: 300 }
 *       400:
 *         description: Missing fields, unknown module, or file fails the module's type/size rules
 */
router.post('/upload-url', requireWorkspaceUser, requestUploadUrl);

/**
 * @swagger
 * /api/files/{id}/confirm:
 *   post:
 *     summary: Confirm a presigned upload completed (verifies against S3, never trusts the client)
 *     tags: [Files]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Upload confirmed
 *       400:
 *         description: Object not found in S3 yet, or fails validation once the real content-type/size is known
 *       404:
 *         description: File record not found
 */
router.post('/:id/confirm', requireWorkspaceUser, confirmUpload);

/**
 * @swagger
 * /api/files:
 *   get:
 *     summary: List confirmed files, optionally filtered by module and/or entityId
 *     tags: [Files]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: module
 *         schema: { type: string }
 *       - in: query
 *         name: entityId
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: List of files
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 files:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/FileAsset' }
 */
router.get('/', requireWorkspaceUser, listFiles);

/**
 * @swagger
 * /api/files/{id}/url:
 *   get:
 *     summary: Get a fresh short-lived presigned download URL for a confirmed file
 *     tags: [Files]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: preview
 *         required: false
 *         description: Pass 1 to get a link that shows the file in the browser instead of downloading it. Works for images and PDFs only; other types still return a download link (previewable=false).
 *         schema: { type: string, enum: ["1", "true"] }
 *     responses:
 *       200:
 *         description: Presigned URL
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 url: { type: string }
 *                 expiresIn: { type: number, example: 600 }
 *                 previewable: { type: boolean, description: "Can this file type be shown in the browser?" }
 *                 inline: { type: boolean, description: "true when url shows the file in the browser, false when it downloads" }
 *                 mimeType: { type: string }
 *                 fileName: { type: string }
 *       403:
 *         description: Not allowed to open this file (e.g. another employee's identity document)
 *       404:
 *         description: File not found (or not yet confirmed)
 */
router.get('/:id/url', requireWorkspaceUser, getDownloadUrl);
// Same handler under the path the web app calls.
router.get('/:id/download-url', requireWorkspaceUser, getDownloadUrl);

/**
 * @swagger
 * /api/files/{id}:
 *   delete:
 *     summary: Delete a file (removes the S3 object and marks the record deleted)
 *     tags: [Files]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: File deleted
 *       404:
 *         description: File not found
 */
router.delete('/:id', requireWorkspaceUser, deleteFile);

export default router;
