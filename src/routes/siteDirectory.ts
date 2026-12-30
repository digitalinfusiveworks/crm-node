import express, { Request, Response } from 'express';
import { rateLimit } from '../middleware/rateLimit';
import { getSiteDirectoryCached } from '../services/siteDirectory';

/**
 * Public, unauthenticated data for the website's /sitemap page (all pages, tools, blogs and glossary by category).
 *   GET /api/public/sitemap
 * Read-only; cached in-process and via ETag / Cache-Control so crawlers and visitors cost one database build per 5 minutes.
 */
const router = express.Router();

const limiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.SITE_DIRECTORY_RATE_LIMIT) || 60,
  code: 'RATE_LIMITED',
  message: 'Too many requests. Please slow down.',
});

/**
 * @swagger
 * /api/public/sitemap:
 *   get:
 *     summary: Site directory — every public page, free tool, blog post and glossary term, grouped by category
 *     description: Powers the human-readable /sitemap page on the website. Same sources as the XML sitemaps. Cached 5 minutes; supports ETag / If-None-Match.
 *     tags: [SEO]
 *     responses:
 *       200: { description: Directory (totals, pages, tools, blogs, glossary) }
 *       304: { description: Not modified }
 *       503: { description: Temporarily unavailable }
 */
router.get('/', limiter, async (req: Request, res: Response) => {
  try {
    const dir = await getSiteDirectoryCached();
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    res.setHeader('ETag', dir.etag);
    if (req.headers['if-none-match'] === dir.etag) { res.status(304).end(); return; }
    res.type('application/json').status(200).send(dir.body);
  } catch (err) {
    console.error('[site-directory] failed', err);
    res.status(503).setHeader('Retry-After', '60');
    res.json({ message: 'Temporarily unavailable' });
  }
});

export default router;
