import express, { Request, Response } from 'express';
import { getFile } from '../services/seoVisibility/service';

/**
 * Public, unauthenticated crawler files — generated from the database (see services/seoVisibility).
 *
 *   /sitemap.xml                 Index of one child sitemap per category (pages, free tools, blog, glossary).
 *   /sitemap-<section>-<category>[-n].xml   e.g. sitemap-tools-finance.xml, sitemap-blog-seo-tips.xml (any slug).
 *   /robots.txt   /llms.txt   /llms-full.txt (optional)
 *
 * These are served from the stored snapshot (one indexed read), with ETag + Cache-Control so CloudFront and crawlers
 * can cache them. The public site's domain must route exactly these paths to this backend (see docs/SEO_VISIBILITY.md).
 */
const router = express.Router();

const FILE_RE = /^\/(sitemap(?:-[a-z0-9]+)*\.xml|robots\.txt|llms(?:-full)?\.txt)$/;
const CACHE = 'public, max-age=300, stale-while-revalidate=3600';

router.get(FILE_RE, async (req: Request, res: Response) => {
  const name = (req.params as any)[0] as string;
  try {
    const file = await getFile(name);
    if (!file) {
      // Old child sitemaps (sitemap-blogs.xml …) were merged into the single combined /sitemap.xml: send crawlers there.
      if (/^sitemap-(pages|tools|blogs|glossary)(-\d+)?\.xml$/.test(name)) { res.redirect(301, '/sitemap.xml'); return; }
      res.status(404).type('text/plain').send('Not found'); return;
    }
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Cache-Control', CACHE);
    res.setHeader('ETag', file.etag);
    res.setHeader('Last-Modified', file.lastModified.toUTCString());
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers['if-none-match'] === file.etag) { res.status(304).end(); return; }
    res.status(200).send(file.body);
  } catch (err) {
    console.error('[seo-public] failed to serve', name, err);
    res.status(503).setHeader('Retry-After', '60');
    res.type('text/plain').send('Temporarily unavailable');
  }
});

// Old hard-coded sitemap names (crm.keywordsfly.com era) → the new index.
const LEGACY = ['/page-sitemap.xml', '/product-sitemap.xml', '/industry-sitemap.xml', '/company-sitemap.xml', '/resource-sitemap.xml', '/legal-sitemap.xml', '/blog-post-sitemap.xml', '/sitemap.xsl'];
router.get(LEGACY, (_req: Request, res: Response) => { res.redirect(301, '/sitemap.xml'); });

export default router;