import express from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import { adminAiProviders, adminAiGenerate, adminAiGenerateStream } from '../controllers/glossaryAi';
import { aiLimiter } from '../controllers/aiDraft';
import { GLOSSARY_KIND } from '../services/blogAi/kinds';
import {
  adminListTerms,
  adminGetTerm,
  adminCreateTerm,
  adminUpdateTerm,
  adminSetStatus,
  adminDeleteTerm,
  adminListRevisions,
  publicListTerms,
  publicGetTerm,
} from '../controllers/glossary';
import {
  adminListCategories,
  adminCreateCategory,
  adminUpdateCategory,
  adminDeleteCategory,
  publicListCategories,
} from '../controllers/glossaryCategory';

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Glossary
 *   description: CMS-style glossary module. Terms are authored in the SuperAdmin console and
 *     surfaced publicly once published — used to power the marketing-site /glossary pages.
 *     Same shape as the Blog module, minus authors.
 */

// ── SuperAdmin (console) — must be declared before the public "/:slug" route ──

/**
 * @swagger
 * /api/glossary/admin:
 *   get:
 *     summary: List all glossary terms (any status)
 *     tags: [Glossary]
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
router.get('/admin', requireAdminPermission('glossary', 'read'), adminListTerms);

/**
 * @swagger
 * /api/glossary/admin/ai/providers:
 *   get:
 *     summary: Which AI engines (Claude / ChatGPT / Gemini) are configured on the server
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ providers: [{ id, label, configured, model }] }" }
 * /api/glossary/admin/ai/generate:
 *   post:
 *     summary: Draft a glossary term with one or more AI engines (compare side by side)
 *     description: Returns one result per requested engine; a failing engine never blocks the others.
 *       Nothing is saved - the admin picks a draft in the editor and saves it as usual.
 *       Rate limited per super admin (AI_RATE_LIMITED).
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [prompt, providers]
 *             properties:
 *               prompt:       { type: string, description: "The term, or a term plus guidance" }
 *               providers:    { type: array, items: { type: string, enum: [claude, openai, gemini] } }
 *               tone:         { type: string }
 *               length:       { type: string, enum: [short, medium, long] }
 *               audience:     { type: string }
 *               focusKeyword: { type: string }
 *     responses:
 *       200: { description: "{ results: [{ provider, model, ok, draft?, error?, ms, usage? }] }" }
 *       400: { description: Prompt missing / too long, or no provider chosen }
 *       429: { description: AI_RATE_LIMITED }
 */
// Must stay above the '/admin/:id' routes below.
router.get('/admin/ai/providers', requireAdminPermission('glossary', 'write'), adminAiProviders);
const glossaryAiLimiter = aiLimiter(GLOSSARY_KIND);
/**
 * @swagger
 * /api/glossary/admin/ai/generate-stream:
 *   post:
 *     summary: Same as /admin/ai/generate, but streams live progress
 *     description: >
 *       Takes the same body as /admin/ai/generate and answers with newline-delimited JSON
 *       (application/x-ndjson). Events: start, progress (provider, stage, pct, words, elapsedMs),
 *       result (one provider finished), complete ({ results } - same shape as the plain endpoint),
 *       ping (keep-alive). Validation errors are a normal JSON 400 before the stream opens.
 *       Closing the connection cancels the upstream AI requests. Shares the AI_RATE_LIMITED budget.
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: NDJSON event stream }
 *       400: { description: Prompt missing / too long, or no provider chosen }
 *       429: { description: AI_RATE_LIMITED }
 */
router.post('/admin/ai/generate', requireAdminPermission('glossary', 'write'), glossaryAiLimiter, adminAiGenerate);
// Same job, streamed: live progress as NDJSON. Shares the limiter so both routes draw on one budget.
router.post('/admin/ai/generate-stream', requireAdminPermission('glossary', 'write'), glossaryAiLimiter, adminAiGenerateStream);

/**
 * @swagger
 * /api/glossary/admin/categories:
 *   get:
 *     summary: List glossary categories (with term counts)
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Create a glossary category
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [name], properties: { name: { type: string } } }
 *     responses:
 *       201: { description: Created }
 */
router.get('/admin/categories', requireAdminPermission('glossary', 'read'), adminListCategories);
router.post('/admin/categories', requireAdminPermission('glossary', 'write'), adminCreateCategory);

/**
 * @swagger
 * /api/glossary/admin/categories/{id}:
 *   put:
 *     summary: Rename a glossary category
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete a glossary category (blocked if terms still use it)
 *     tags: [Glossary]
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
router.put('/admin/categories/:id', requireAdminPermission('glossary', 'update'), adminUpdateCategory);
router.delete('/admin/categories/:id', requireAdminPermission('glossary', 'delete'), adminDeleteCategory);

/**
 * @swagger
 * /api/glossary/admin/{id}:
 *   get:
 *     summary: Get a single term by id (any status)
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 */
router.get('/admin/:id', requireAdminPermission('glossary', 'read'), adminGetTerm);

/**
 * @swagger
 * /api/glossary/admin/{id}/revisions:
 *   get:
 *     summary: Paginated edit history for a term — who changed what, and when
 *     tags: [Glossary]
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
router.get('/admin/:id/revisions', requireAdminPermission('glossary', 'read'), adminListRevisions);

/**
 * @swagger
 * /api/glossary/admin:
 *   post:
 *     summary: Create a new glossary term
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title]
 *             properties:
 *               title: { type: string }
 *               subtitle: { type: string }
 *               excerpt: { type: string }
 *               content: { type: string, description: "Rich HTML from the editor" }
 *               coverImage:
 *                 type: object
 *                 properties: { url: { type: string }, alt: { type: string } }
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
router.post('/admin', requireAdminPermission('glossary', 'write'), adminCreateTerm);

/**
 * @swagger
 * /api/glossary/admin/{id}:
 *   put:
 *     summary: Update a glossary term
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 */
router.put('/admin/:id', requireAdminPermission('glossary', 'update'), adminUpdateTerm);

/**
 * @swagger
 * /api/glossary/admin/{id}/status:
 *   patch:
 *     summary: Change a term's status (e.g. publish / unpublish / schedule)
 *     tags: [Glossary]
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
router.patch('/admin/:id/status', requireAdminPermission('glossary', 'publish'), adminSetStatus);

/**
 * @swagger
 * /api/glossary/admin/{id}:
 *   delete:
 *     summary: Delete a glossary term
 *     tags: [Glossary]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 */
router.delete('/admin/:id', requireAdminPermission('glossary', 'delete'), adminDeleteTerm);

// ── Public (consumed by the CRM marketing/glossary frontend) ──────────────────

/**
 * @swagger
 * /api/glossary:
 *   get:
 *     summary: List published glossary terms
 *     tags: [Glossary]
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
router.get('/', publicListTerms);

/**
 * @swagger
 * /api/glossary/categories:
 *   get:
 *     summary: List categories that have at least one published term
 *     tags: [Glossary]
 *     responses:
 *       200: { description: OK }
 */
router.get('/categories', publicListCategories);

/**
 * @swagger
 * /api/glossary/{slug}:
 *   get:
 *     summary: Get a single published term by slug (includes related terms)
 *     tags: [Glossary]
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OK }
 *       404: { description: Not found }
 */
router.get('/:slug', publicGetTerm);

export default router;