import express from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import { rateLimit } from '../middleware/rateLimit';
import {
  publicListGuides, publicGetGuide, adminListGuides, adminCreateGuide, adminUpdateGuide, adminDeleteGuide,
  adminListCategories, adminCreateCategory, adminRenameCategory, adminDeleteCategory,
} from '../controllers/guides';

const router = express.Router();

/**
 * @swagger
 * /api/guides:
 *   get:
 *     summary: Published training videos (public, used by the website's /guide page)
 *     tags: [Guides]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer }, description: "1-based page; with page/limit/category/q the answer is one page plus featured, total, pages and categories" }
 *       - { in: query, name: limit, schema: { type: integer }, description: "Page size, 1-50, default 9" }
 *       - { in: query, name: category, schema: { type: string } }
 *       - { in: query, name: q, schema: { type: string }, description: "Search title, description and category" }
 *       - { in: query, name: featured, schema: { type: string }, description: "0 = do not split the featured video out; keep it first in the list" }
 *     responses:
 *       200: { description: "{ videos: [{ title, description, youtubeId, category, level, duration, featured }] }" }
 * /api/guides/video/{youtubeId}:
 *   get:
 *     summary: One published video by YouTube id (public)
 *     tags: [Guides]
 *     responses:
 *       200: { description: "{ video }" }
 *       404: { description: Not found }
 * /api/guides/admin/categories:
 *   get:
 *     summary: Video categories with their video counts
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ categories: [{ _id, name, count }] }" }
 *   post:
 *     summary: Create a category (`name`, 2-40 characters)
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Created }
 *       409: { description: Already exists }
 * /api/guides/admin/categories/{id}:
 *   put:
 *     summary: Rename a category (its videos move to the new name)
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete a category no video uses
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Deleted }
 *       409: { description: Videos still use it }
 * /api/guides/admin:
 *   get:
 *     summary: All training videos, published or not
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Add a video (`video` is a YouTube link or embed code)
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Created }
 * /api/guides/admin/{id}:
 *   put:
 *     summary: Edit a video
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete a video
 *     tags: [Guides]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 */
router.get('/', rateLimit({ windowMs: 60 * 1000, max: 120, code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }), publicListGuides);
router.get('/video/:youtubeId', rateLimit({ windowMs: 60 * 1000, max: 120, code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }), publicGetGuide);
router.get('/admin/categories', requireAdminPermission('guides', 'read'), adminListCategories);
router.post('/admin/categories', requireAdminPermission('guides', 'write'), adminCreateCategory);
router.put('/admin/categories/:id', requireAdminPermission('guides', 'update'), adminRenameCategory);
router.delete('/admin/categories/:id', requireAdminPermission('guides', 'delete'), adminDeleteCategory);
router.get('/admin', requireAdminPermission('guides', 'read'), adminListGuides);
router.post('/admin', requireAdminPermission('guides', 'write'), adminCreateGuide);
router.put('/admin/:id', requireAdminPermission('guides', 'update'), adminUpdateGuide);
router.delete('/admin/:id', requireAdminPermission('guides', 'delete'), adminDeleteGuide);

export default router;
