import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { listErrorLogs, getErrorLog, errorLogSummary, resolveErrorLog } from '../controllers/errorLogs';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Error Logs
 *   description: Server-side anomalies — every HTTP 5xx response, uncaught process error and failed cron job. Super admin only.
 */

/**
 * @swagger
 * /api/superadmin/error-logs:
 *   get:
 *     summary: List error logs (newest first, paged; stack/body omitted — use GET /{id} for those)
 *     tags: [Error Logs]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: query, name: statusCode, schema: { type: integer, minimum: 500, maximum: 599 } }
 *       - { in: query, name: source, schema: { type: string, enum: [http, process, job] } }
 *       - { in: query, name: level, schema: { type: string, enum: [error, fatal] } }
 *       - { in: query, name: resolved, schema: { type: boolean } }
 *       - { in: query, name: method, schema: { type: string }, example: POST }
 *       - { in: query, name: route, schema: { type: string }, description: "Exact matched pattern, e.g. /api/leads/:id" }
 *       - { in: query, name: path, schema: { type: string }, description: "Contains (case-insensitive) on the concrete URL path" }
 *       - { in: query, name: search, schema: { type: string }, description: "Contains, on the error message" }
 *       - { in: query, name: workspaceId, schema: { type: string } }
 *       - { in: query, name: userId, schema: { type: string } }
 *       - { in: query, name: requestId, schema: { type: string }, description: "The X-Request-Id a user quotes" }
 *       - { in: query, name: fingerprint, schema: { type: string } }
 *       - { in: query, name: jobName, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string, format: date-time } }
 *       - { in: query, name: to, schema: { type: string, format: date-time } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25, maximum: 100 } }
 *     responses:
 *       200: { description: "{ items, total, page, limit, pages }" }
 *       400: { description: Invalid filter }
 *       401: { description: Not authenticated }
 *       403: { description: Super admin access required }
 */
router.get('/', requireSuperAdmin, listErrorLogs);

/**
 * @swagger
 * /api/superadmin/error-logs/summary:
 *   get:
 *     summary: Failures grouped by fingerprint with counts — what to fix first
 *     description: Defaults to the last 24 hours and unresolved rows. Accepts the same filters as the list.
 *     tags: [Error Logs]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: query, name: from, schema: { type: string, format: date-time }, description: "Default: 24h ago" }
 *       - { in: query, name: to, schema: { type: string, format: date-time } }
 *       - { in: query, name: resolved, schema: { type: boolean, default: false } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 100 } }
 *     responses:
 *       200: { description: "{ range, total, byStatus[], groups[] } — each group has count, route, message, firstSeen, lastSeen, affectedWorkspaces, affectedUsers, lastLogId" }
 */
router.get('/summary', requireSuperAdmin, errorLogSummary);

/**
 * @swagger
 * /api/superadmin/error-logs/{id}:
 *   get:
 *     summary: One error with full stack trace, redacted request body and response sent
 *     tags: [Error Logs]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The full ErrorLog row }
 *       404: { description: Not found }
 */
router.get('/:id', requireSuperAdmin, getErrorLog);

/**
 * @swagger
 * /api/superadmin/error-logs/{id}/resolve:
 *   patch:
 *     summary: Mark an error (or every row with the same fingerprint) resolved / unresolved
 *     tags: [Error Logs]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               resolved: { type: boolean, default: true }
 *               allWithSameFingerprint: { type: boolean, default: false }
 *     responses:
 *       200: { description: "{ updated, resolved }" }
 */
router.patch('/:id/resolve', requireSuperAdmin, resolveErrorLog);

export default router;
