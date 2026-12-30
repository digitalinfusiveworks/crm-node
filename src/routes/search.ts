import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { globalSearch } from '../controllers/search';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Search
 *   description: Global search across CRM modules (leads, deals, support tickets). Team members are never included in results.
 */

/**
 * @swagger
 * components:
 *   schemas:
 *     SearchResult:
 *       type: object
 *       properties:
 *         type:
 *           type: string
 *           enum: [lead, deal, ticket]
 *           description: Which module this result came from
 *         id:
 *           type: string
 *         title:
 *           type: string
 *           description: Primary display text (lead name, deal name, ticket subject)
 *         subtitle:
 *           type: string
 *           description: Secondary display text (company, category, etc.)
 *         status:
 *           type: string
 *           description: Module-specific status/stage field
 *         updatedAt:
 *           type: string
 *           format: date-time
 */

/**
 * @swagger
 * /api/search:
 *   get:
 *     summary: Search across leads, deals, and support tickets from one bar
 *     description: >
 *       Case-insensitive search across the current workspace's leads, deals, and
 *       support tickets. Team members (and any other non-CRM-record module) are
 *       intentionally excluded. Use the `types` param to restrict to specific
 *       modules. Results are merged and sorted by most recently updated.
 *     tags: [Search]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *           minLength: 2
 *         description: Search text (min 2 characters)
 *         example: northwind
 *       - in: query
 *         name: types
 *         schema:
 *           type: string
 *         description: Comma-separated subset of module types to search
 *         example: lead,deal
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *           maximum: 50
 *         description: Max results returned per module
 *     responses:
 *       200:
 *         description: Merged search results across modules
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 query:
 *                   type: string
 *                 total:
 *                   type: integer
 *                 byType:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       type:
 *                         type: string
 *                       label:
 *                         type: string
 *                       count:
 *                         type: integer
 *                 results:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/SearchResult'
 *       400:
 *         description: Missing/too-short query, or invalid types filter
 *       401:
 *         description: Unauthorized
 */
router.get('/', requireAuth, globalSearch);

export default router;
