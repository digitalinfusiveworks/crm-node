import express from 'express';
import { requireAdminPermission, requireAnyAdminPermission } from '../middleware/adminAccess';
import { rateLimit } from '../middleware/rateLimit';
import { adminAiProviders, adminAiGenerate, adminAiGenerateStream } from '../controllers/blogAi';
import { aiLimiter } from '../controllers/aiDraft';
import { BLOG_KIND } from '../services/blogAi/kinds';
import {
  adminListPosts,
  adminGetPost,
  adminCreatePost,
  adminUpdatePost,
  adminSetStatus,
  adminDeletePost,
  adminListRevisions,
  publicListPosts,
  publicGetPost,
} from '../controllers/blog';
import {
  adminListCategories,
  adminCreateCategory,
  adminUpdateCategory,
  adminDeleteCategory,
  publicListCategories,
} from '../controllers/blogCategory';
import {
  adminListAuthors,
  adminCreateAuthor,
  adminUpdateAuthor,
  adminDeleteAuthor,
  adminRequestAvatarUploadUrl,
} from '../controllers/blogAuthor';

const router = express.Router();

// AI blog generation: each call can cost real money (up to 3 provider calls),
// so it is capped per super admin (see aiLimiter in controllers/aiDraft.ts).
const blogAiLimiter = aiLimiter(BLOG_KIND);

// Public, unauthenticated endpoints: cap each visitor. One shared budget across list, categories and post.
// In-memory per process (like the other limiters). Override with BLOG_PUBLIC_RATE_LIMIT (requests per minute).
const publicLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.BLOG_PUBLIC_RATE_LIMIT) || 120,
  code: 'RATE_LIMITED',
  message: 'Too many requests. Please slow down.',
});

/**
 * @swagger
 * tags:
 *   name: Blog
 *   description: CMS-style blog module. Posts are authored in the SuperAdmin console and
 *     surfaced publicly once published — used to power the marketing-site /blog pages.
 */

// ── SuperAdmin (console) — must be declared before the public "/:slug" route ──

/**
 * @swagger
 * /api/blog/admin:
 *   get:
 *     summary: List all blog posts (any status)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [draft, scheduled, published] }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *     responses:
 *       200: { description: OK }
 */
router.get('/admin', requireAdminPermission('blog', 'read'), adminListPosts);

// AI generation. Must stay above the '/admin/:id' routes below.
router.get('/admin/ai/providers', requireAdminPermission('blog', 'write'), adminAiProviders);
router.post('/admin/ai/generate', requireAdminPermission('blog', 'write'), blogAiLimiter, adminAiGenerate);
/**
 * @swagger
 * /api/blog/admin/ai/generate-stream:
 *   post:
 *     summary: Same as /admin/ai/generate, but streams live progress
 *     description: >
 *       Takes the same body as /admin/ai/generate and answers with newline-delimited JSON
 *       (application/x-ndjson). Events: start, progress (provider, stage, pct, words, elapsedMs),
 *       result (one provider finished), complete ({ results } - same shape as the plain endpoint),
 *       ping (keep-alive). Validation errors are a normal JSON 400 before the stream opens.
 *       Closing the connection cancels the upstream AI requests. Shares the AI_RATE_LIMITED budget.
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: NDJSON event stream }
 *       400: { description: Prompt missing / too long, or no provider chosen }
 *       429: { description: AI_RATE_LIMITED }
 */
// Same job, streamed: live progress as NDJSON. Shares the limiter so both routes draw on one budget.
router.post('/admin/ai/generate-stream', requireAdminPermission('blog', 'write'), blogAiLimiter, adminAiGenerateStream);

/**
 * @swagger
 * /api/blog/admin/categories:
 *   get:
 *     summary: List blog categories (with post counts)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Create a blog category
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [name], properties: { name: { type: string } } }
 *     responses:
 *       201: { description: Created }
 */
router.get('/admin/categories', requireAnyAdminPermission([['blogCategories', 'read'], ['blog', 'read']]), adminListCategories);
router.post('/admin/categories', requireAdminPermission('blogCategories', 'write'), adminCreateCategory);

/**
 * @swagger
 * /api/blog/admin/categories/{id}:
 *   put:
 *     summary: Rename a blog category
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete a blog category (blocked if posts still use it)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 *       409: { description: Category still in use }
 */
router.put('/admin/categories/:id', requireAdminPermission('blogCategories', 'update'), adminUpdateCategory);
router.delete('/admin/categories/:id', requireAdminPermission('blogCategories', 'delete'), adminDeleteCategory);

/**
 * @swagger
 * /api/blog/admin/authors:
 *   get:
 *     summary: List blog authors (with post counts)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Create a blog author
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, position]
 *             properties:
 *               name: { type: string }
 *               position: { type: string, description: "e.g. Editor, Senior Writer" }
 *               avatarUrl: { type: string }
 *     responses:
 *       201: { description: Created }
 */
router.get('/admin/authors', requireAnyAdminPermission([['blogAuthors', 'read'], ['blog', 'read']]), adminListAuthors);
router.post('/admin/authors', requireAdminPermission('blogAuthors', 'write'), adminCreateAuthor);

/**
 * @swagger
 * /api/blog/admin/authors/avatar-upload-url:
 *   post:
 *     summary: Request a presigned URL to upload a blog author's photo (max 1MB, images only)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fileName, mimeType, sizeBytes]
 *             properties:
 *               entityId: { type: string, description: "Existing author id, when editing" }
 *               fileName: { type: string, example: jane-doe.jpg }
 *               mimeType: { type: string, example: image/jpeg }
 *               sizeBytes: { type: number, example: 204800 }
 *     responses:
 *       201:
 *         description: Presigned upload URL issued
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 uploadUrl: { type: string }
 *                 key: { type: string }
 *                 expiresIn: { type: number, example: 300 }
 *       400:
 *         description: Missing fields, or file fails the 1MB/image-type rules
 */
router.post('/admin/authors/avatar-upload-url', requireAdminPermission('blogAuthors', 'write'), adminRequestAvatarUploadUrl);

/**
 * @swagger
 * /api/blog/admin/authors/{id}:
 *   put:
 *     summary: Update a blog author's name, position, or avatar
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete a blog author (blocked if posts still use them)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 *       409: { description: Author still in use }
 */
router.put('/admin/authors/:id', requireAdminPermission('blogAuthors', 'update'), adminUpdateAuthor);
router.delete('/admin/authors/:id', requireAdminPermission('blogAuthors', 'delete'), adminDeleteAuthor);

/**
 * @swagger
 * /api/blog/admin/{id}:
 *   get:
 *     summary: Get a single post by id (any status)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 */
router.get('/admin/:id', requireAdminPermission('blog', 'read'), adminGetPost);

/**
 * @swagger
 * /api/blog/admin/{id}/revisions:
 *   get:
 *     summary: Paginated edit history for a post — who changed what, and when
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *     responses:
 *       200: { description: OK }
 */
router.get('/admin/:id/revisions', requireAdminPermission('blog', 'read'), adminListRevisions);

/**
 * @swagger
 * /api/blog/admin:
 *   post:
 *     summary: Create a new blog post
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, author]
 *             properties:
 *               title: { type: string }
 *               subtitle: { type: string }
 *               excerpt: { type: string }
 *               content: { type: string, description: "Rich HTML from the editor" }
 *               coverImage:
 *                 type: object
 *                 properties: { url: { type: string }, alt: { type: string } }
 *               author:
 *                 type: object
 *                 required: [name, position]
 *                 properties:
 *                   name: { type: string }
 *                   position: { type: string, description: "e.g. Editor, Senior Writer" }
 *                   avatarUrl: { type: string }
 *               category: { type: string }
 *               tags: { type: array, items: { type: string } }
 *               status: { type: string, enum: [draft, scheduled, published] }
 *               slug: { type: string, description: "Optional — auto-derived from title if omitted" }
 *               seo:
 *                 type: object
 *                 properties:
 *                   title: { type: string }
 *                   description: { type: string }
 *                   focusKeyword: { type: string }
 *     responses:
 *       201: { description: Created }
 */
router.post('/admin', requireAdminPermission('blog', 'write'), adminCreatePost);

/**
 * @swagger
 * /api/blog/admin/{id}:
 *   put:
 *     summary: Update a blog post
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 */
router.put('/admin/:id', requireAdminPermission('blog', 'update'), adminUpdatePost);

/**
 * @swagger
 * /api/blog/admin/{id}/status:
 *   patch:
 *     summary: Change a post's status (e.g. publish / unpublish / schedule)
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [draft, scheduled, published] }
 *               scheduledAt: { type: string, format: date-time }
 *     responses:
 *       200: { description: OK }
 */
router.patch('/admin/:id/status', requireAdminPermission('blog', 'publish'), adminSetStatus);

/**
 * @swagger
 * /api/blog/admin/{id}:
 *   delete:
 *     summary: Delete a blog post
 *     tags: [Blog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 */
router.delete('/admin/:id', requireAdminPermission('blog', 'delete'), adminDeletePost);

// ── Public (consumed by the CRM marketing/blog frontend) ──────────────────────

/**
 * @swagger
 * /api/blog:
 *   get:
 *     summary: List published blog posts
 *     tags: [Blog]
 *     parameters:
 *       - in: query
 *         name: category
 *         schema: { type: string }
 *       - in: query
 *         name: tag
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer }
 *       - in: query
 *         name: limit
 *         schema: { type: integer }
 *     responses:
 *       200: { description: OK }
 */
router.get('/', publicLimiter, publicListPosts);

/**
 * @swagger
 * /api/blog/categories:
 *   get:
 *     summary: List categories that have at least one published post
 *     tags: [Blog]
 *     responses:
 *       200: { description: OK }
 */
router.get('/categories', publicLimiter, publicListCategories);

/**
 * @swagger
 * /api/blog/{slug}:
 *   get:
 *     summary: Get a single published post by slug (includes related posts)
 *     tags: [Blog]
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 *       404: { description: Not found }
 */
router.get('/:slug', publicLimiter, publicGetPost);

export default router;