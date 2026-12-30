import express, { Request, Response } from 'express';
import BlogPost from '../models/BlogPost';
import { resolveRedirectSlug } from '../services/blogSlug';
import { buildSeoHead, injectSeo, injectBody, buildArticleBody } from '../services/blogSeo';

/**
 * Serves GET /blog/:slug as the normal frontend page (index.html) with this
 * post's SEO tags already in <head>. The React app then loads and takes over
 * exactly as before; only the HTML crawlers read has changed.
 *
 *  - live post          -> 200, shell + that post's tags
 *  - renamed post's old -> 301 to the current URL (real HTTP redirect, so Google
 *    slug                  transfers ranking)
 *  - unknown slug       -> 404, plain shell (the app shows its own "not found")
 *
 * This route only receives traffic if your web server / proxy forwards
 * /blog/<slug> to this backend (see INSTALL.md). If it doesn't, the site keeps
 * working exactly as it does today.
 */

const router = express.Router();

const SHELL_HEADER = 'x-blog-seo-shell';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,200}$/;

export function getSiteUrl(): string {
  const url =
    process.env.SITE_URL ||
    (process.env.NODE_ENV === 'production' ? 'https://cubigent.com' : 'http://localhost:5173');
  return url.replace(/\/+$/, '');
}
const getSiteName = () => process.env.SITE_NAME || 'Cubigent';

/**
 * Where to download the website's page shell from: /app-shell.html, the empty app page the website
 * build publishes. The home page (/) is prerendered now, so using it would carry the home page's own
 * <head> extras (its structured data, preloads) into every post. FRONTEND_SHELL_URL overrides it.
 * Must NOT be a URL that routes back to this route.
 */
const shellUrl = () => process.env.FRONTEND_SHELL_URL || `${getSiteUrl()}/app-shell.html`;

let shellCache: { html: string; at: number } | null = null;
export function __resetShellCache(): void { shellCache = null; }

async function getShell(): Promise<string | null> {
  const ttl = Number(process.env.BLOG_SHELL_TTL_MS) || 5 * 60 * 1000;
  if (shellCache && Date.now() - shellCache.at < ttl) return shellCache.html;
  try {
    const r = await fetch(shellUrl(), {
      headers: { [SHELL_HEADER]: '1', accept: 'text/html' },
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const html = await r.text();
    if (!/<\/head>/i.test(html)) throw new Error('response is not an HTML page');
    shellCache = { html, at: Date.now() };
    return html;
  } catch (err: any) {
    console.error('[blogSeo] could not load the frontend page:', err?.message || err);
    // Serve the last good copy rather than failing every visitor.
    return shellCache?.html ?? null;
  }
}

function sendHtml(res: Response, status: number, html: string, cacheControl: string): void {
  // helmet() adds a strict Content-Security-Policy to every response. That
  // policy is right for the JSON API, but it would block the frontend's own
  // scripts, fonts and API calls on this HTML page, so drop it here only.
  res.removeHeader('Content-Security-Policy');
  res.removeHeader('Content-Security-Policy-Report-Only');
  res.status(status).set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': cacheControl,
  }).send(html);
}

router.get('/blog/:slug', async (req: Request, res: Response): Promise<void> => {
  // Loop guard: this route fetches the frontend page itself. If that request
  // ever lands back here, stop instead of recursing.
  if (req.headers[SHELL_HEADER]) { res.status(404).end(); return; }

  const slug = String(req.params.slug || '').toLowerCase();

  try {
    const shell = await getShell();
    if (!shell) { res.status(502).type('text/plain').send('Page temporarily unavailable'); return; }

    if (!SLUG_RE.test(slug)) { sendHtml(res, 404, shell, 'no-cache'); return; }

    const post = await BlogPost.findOne({ slug, status: 'published' })
      .select('title slug subtitle excerpt content coverImage author category tags seo publishedAt updatedAt')
      .populate('author', 'name')
      .populate('category', 'name')
      .lean();

    if (!post) {
      const current = await resolveRedirectSlug(slug);
      if (current) {
        const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        res.set('Cache-Control', 'public, max-age=3600');
        res.redirect(301, `/blog/${encodeURIComponent(current)}${qs}`);
        return;
      }
      sendHtml(res, 404, shell, 'no-cache');
      return;
    }

    const head = buildSeoHead(post as any, { siteUrl: getSiteUrl(), siteName: getSiteName() });
    sendHtml(res, 200, injectBody(injectSeo(shell, head), buildArticleBody(post as any)), 'public, max-age=300');
  } catch (err) {
    console.error('[blogSeo]', err);
    // Never leave a visitor on a blank page: fall back to the plain app shell.
    const shell = shellCache?.html;
    if (shell) { sendHtml(res, 503, shell, 'no-store'); return; }
    res.status(500).type('text/plain').send('Server error');
  }
});

export default router;
