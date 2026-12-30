import express from 'express';
import { requireAdminPermission, requireAnyAdminPermission } from '../middleware/adminAccess';
import { rateLimit } from '../middleware/rateLimit';
import * as pages from '../controllers/seoPages';
import * as issues from '../controllers/seoIssues';
import * as admin from '../controllers/seoAdmin';

/**
 * SEO audit module — platform admin only. Permissions are enforced HERE, on the server, never only in the UI:
 *   seoAudit.read    see audits, reports, every issue        seoAudit.write   run page audits, raise issues
 *   seoAudit.update  bulk/scheduled audits, assign, verify, templates, settings      seoAudit.delete  delete schedules, custom checks
 *   seoFixes.read    developers: issues assigned to them     seoFixes.write   comment, add evidence, submit a fix
 * Developer-scoped routes additionally check, inside the controller, that the issue is assigned to the caller.
 */
const router = express.Router();

const read = requireAdminPermission('seoAudit', 'read');
const run = requireAdminPermission('seoAudit', 'write');
const manage = requireAdminPermission('seoAudit', 'update');
const remove = requireAdminPermission('seoAudit', 'delete');
const issueRead = requireAnyAdminPermission([['seoAudit', 'read'], ['seoFixes', 'read']]);
const issueWork = requireAnyAdminPermission([['seoAudit', 'write'], ['seoFixes', 'write'], ['seoAudit', 'update']]);

// Audits start real network traffic, so each person is capped. In-memory per process, like the other limiters.
// SEO_RATE_LIMIT_SCALE multiplies every cap (default 1); automated tests raise it so one test user can make many calls.
const SCALE = Math.max(1, Number(process.env.SEO_RATE_LIMIT_SCALE) || 1);
const perUser = (name: string, max: number) => rateLimit({ windowMs: 60_000, max: max * SCALE, code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.', key: (req) => `${name}:${(req as any).userId || req.ip}` });
const auditLimiter = perUser('seo-audit', 20);
const bulkLimiter = perUser('seo-bulk', 5);
const syncLimiter = perUser('seo-sync', 12);
const exportLimiter = perUser('seo-export', 15);

// ── overview, pages, audits ───────────────────────────────────────────────────────────────────
router.get('/meta', issueRead, pages.meta);
router.get('/overview', read, pages.overview);
router.get('/pages', read, pages.listPages);
router.get('/pages/lookup', read, pages.lookupPages);
router.post('/pages/sync', read, syncLimiter, pages.syncPages);
router.post('/pages/resolve', read, syncLimiter, pages.resolvePage);
router.get('/pages/:pageId', read, pages.getPage);
router.patch('/pages/:pageId', run, pages.updatePage);
router.get('/pages/:pageId/audits', read, pages.listAudits);
router.post('/pages/:pageId/audits', run, auditLimiter, pages.startAudit('manual'));
router.post('/pages/:pageId/re-audit', run, auditLimiter, pages.startAudit('manual'));
router.get('/pages/:pageId/audits/:runId', read, pages.getAudit);
router.get('/pages/:pageId/audits/:runId/results', read, pages.getAuditResults);
router.get('/pages/:pageId/audits/:runId/report-file', read, exportLimiter, pages.getAuditReportFile);
router.get('/pages/:pageId/compare', read, pages.compareAudits);

// ── bulk audits and the queue ─────────────────────────────────────────────────────────────────
router.post('/bulk', manage, bulkLimiter, admin.startBulk);
router.get('/jobs', read, admin.listJobs);
router.get('/jobs/:jobId', read, admin.getJob);
router.post('/jobs/:jobId/retry', manage, bulkLimiter, admin.retryJobHandler);
router.post('/jobs/:jobId/cancel', manage, admin.cancelJobHandler);

// ── checklists ────────────────────────────────────────────────────────────────────────────────
router.get('/templates', read, admin.listTemplates);
router.post('/templates', manage, admin.createTemplate);
router.get('/templates/:templateId', read, admin.getTemplate);
router.patch('/templates/:templateId', manage, admin.updateTemplate);
router.get('/rules', read, admin.listRules);
router.post('/rules', manage, admin.createRule);
router.patch('/rules/:ruleId', manage, admin.updateRule);
router.delete('/rules/:ruleId', remove, admin.deleteRule);

// ── issues and the developer workflow ─────────────────────────────────────────────────────────
router.get('/issues/dashboard', issueRead, issues.dashboard);
router.get('/people', read, issues.people);
router.get('/issues', issueRead, issues.listIssues);
router.post('/issues', run, issues.createIssue);
router.get('/issues/:issueId', issueRead, issues.getIssue);
router.patch('/issues/:issueId', issueWork, issues.updateIssue);
router.post('/issues/:issueId/assign', manage, issues.assignIssue);
router.post('/issues/:issueId/status', issueWork, issues.changeStatus);
router.post('/issues/:issueId/comments', issueWork, issues.addIssueComment);
router.post('/issues/:issueId/evidence', issueWork, issues.addEvidence);
router.post('/issues/:issueId/submit-review', issueWork, auditLimiter, issues.submitReview);
router.post('/issues/:issueId/verify', manage, auditLimiter, issues.verifyIssue);
router.post('/issues/:issueId/approve-manual', manage, issues.approveManual);
router.post('/issues/:issueId/reject', manage, issues.rejectFix);
router.post('/issues/:issueId/reopen', manage, issues.reopenIssue);

router.get('/notifications', issueRead, issues.listNotifications);
router.post('/notifications/read', issueRead, issues.markNotificationsRead);

// ── reports, schedules, settings, activity ────────────────────────────────────────────────────
router.get('/reports/website', read, admin.websiteReport);
router.get('/reports/export', issueRead, exportLimiter, admin.exportCsv);
router.get('/schedules', read, admin.listSchedules);
router.post('/schedules', manage, admin.createSchedule);
router.patch('/schedules/:scheduleId', manage, admin.updateSchedule);
router.delete('/schedules/:scheduleId', remove, admin.deleteSchedule);
router.get('/settings', read, admin.getSettingsHandler);
router.patch('/settings', manage, admin.updateSettingsHandler);
router.post('/settings/test', manage, auditLimiter, admin.testConnection);
router.get('/activity', read, admin.listActivity);

export default router;
