import express from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import { rateLimit } from '../middleware/rateLimit';
import * as c from '../controllers/seoVisibility';

/**
 * SEO & AI Visibility (robots.txt, llms.txt, sitemaps) — platform admin only; permissions enforced here on the server.
 *   seoVisibility.read     see settings, previews, history, audit trail
 *   seoVisibility.update   edit the draft, regenerate files
 *   seoVisibility.publish  approve & publish a draft, roll back to an earlier version (a staff member cannot approve their own draft)
 */
const router = express.Router();
const read = requireAdminPermission('seoVisibility', 'read');
const edit = requireAdminPermission('seoVisibility', 'update');
const publish = requireAdminPermission('seoVisibility', 'publish');

const SCALE = Math.max(1, Number(process.env.SEO_RATE_LIMIT_SCALE) || 1);
const limiter = rateLimit({ windowMs: 60_000, max: 20 * SCALE, code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.', key: (req) => `seo-vis:${(req as any).userId || req.ip}` });

router.get('/', read, c.state);
router.put('/draft', edit, c.saveDraft);
router.delete('/draft', edit, c.discardDraft);
router.get('/preview', read, c.preview);
router.post('/publish', publish, limiter, c.publish);
router.post('/regenerate', edit, limiter, c.regenerate);
router.get('/revisions', read, c.revisions);
router.get('/revisions/:version', read, c.revision);
router.post('/revisions/:version/rollback', publish, limiter, c.rollback);
router.get('/audit', read, c.audit);

export default router;
