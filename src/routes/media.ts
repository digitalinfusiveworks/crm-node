import express from 'express';
import { requireAnyAdminPermission } from '../middleware/adminAccess';
import { adminListImages, adminUploadImage, adminDeleteImage, adminBulkDeleteImages, publicGetImage, IMAGE_TYPES, MAX_IMAGE_BYTES } from '../controllers/media';

const router = express.Router();
const canUse = requireAnyAdminPermission([['blog', 'write'], ['glossary', 'write']]);

/**
 * @swagger
 * /api/media/admin/images:
 *   get:
 *     summary: Uploaded cover images, newest first
 *     tags: [Media]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Upload a cover image (raw bytes, max 5 MB); stored in S3 as WebP
 *     tags: [Media]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         image/*: { schema: { type: string, format: binary } }
 *     responses:
 *       201: { description: "{ image: { url } }" }
 * /api/media/admin/images/{id}:
 *   delete:
 *     summary: Delete an image that no blog post or glossary term uses
 *     tags: [Media]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Deleted }
 *       409: { description: Still in use }
 * /api/media/admin/images/bulk-delete:
 *   post:
 *     summary: Delete many images at once (max 100). Images still used by a post or term are skipped and reported.
 *     tags: [Media]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json: { schema: { type: object, properties: { ids: { type: array, items: { type: string } } } } }
 *     responses:
 *       200: { description: "{ deleted: [id], skipped: [{ id, fileName, reason }], failed: [id] }" }
 * /api/media/files/{id}:
 *   get:
 *     summary: The image itself (public)
 *     tags: [Media]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Image bytes }
 */
router.get('/admin/images', canUse, adminListImages);
// Permission is checked before the body is read, so strangers cannot make the server buffer uploads.
router.post('/admin/images', canUse, express.raw({ type: IMAGE_TYPES, limit: MAX_IMAGE_BYTES }), adminUploadImage);
router.delete('/admin/images/:id', requireAnyAdminPermission([['blog', 'delete'], ['glossary', 'delete']]), adminDeleteImage);
router.post('/admin/images/bulk-delete', requireAnyAdminPermission([['blog', 'delete'], ['glossary', 'delete']]), adminBulkDeleteImages);
router.get('/files/:id', publicGetImage);

export default router;
