import { hostIsPublic, validateUrl } from './ssrf';

export interface RenderResult {
  ok: boolean;
  /** true when no browser is installed on this server — the caller falls back to HTML mode and says so. */
  unavailable?: boolean;
  html?: string;
  status?: number;
  finalUrl?: string;
  error?: string;
}

let playwright: any | undefined;
function loadPlaywright(): any | null {
  if (playwright !== undefined) return playwright;
  for (const name of ['playwright-core', 'playwright']) {
    try { playwright = require(name); return playwright; } catch { /* try the next */ }
  }
  playwright = null;
  return null;
}

/** Is rendered mode switched on AND is a browser library present? (The browser binary itself is only known at launch.) */
export function renderingAvailable(): boolean {
  return process.env.SEO_RENDER_ENABLED === 'true' && !!loadPlaywright();
}

/**
 * Fetch a page with JavaScript executed, in a headless browser. Every request the page makes — not just the
 * first — is checked: the target must pass the same URL rules, and its host must resolve to a public address,
 * so a page cannot make the audit server call into the internal network.
 */
export async function renderPage(url: string, opts: { timeoutMs: number; userAgent: string; allowedHosts?: string[] }): Promise<RenderResult> {
  const pw = loadPlaywright();
  if (process.env.SEO_RENDER_ENABLED !== 'true' || !pw) return { ok: false, unavailable: true, error: 'No headless browser is installed or enabled on this server.' };
  const first = validateUrl(url, { allowedHosts: opts.allowedHosts });
  if (!first.ok) return { ok: false, error: first.reason };

  let browser: any;
  try {
    browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  } catch (err: any) {
    return { ok: false, unavailable: true, error: `The browser could not be started: ${String(err?.message || err).split('\n')[0].slice(0, 200)}` };
  }
  try {
    const context = await browser.newContext({ userAgent: opts.userAgent, javaScriptEnabled: true, serviceWorkers: 'block' });
    await context.route('**/*', async (route: any) => {
      const reqUrl = route.request().url();
      if (/^(data|blob|about):/i.test(reqUrl)) return route.continue();
      const v = validateUrl(reqUrl);
      let allowed = v.ok;
      if (allowed && v.url) allowed = await hostIsPublic(v.url.hostname);
      return allowed ? route.continue() : route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'networkidle', timeout: opts.timeoutMs });
    const html = await page.content();
    return { ok: true, html, status: response?.status(), finalUrl: page.url() };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err).split('\n')[0].slice(0, 300) };
  } finally {
    await browser.close().catch(() => undefined);
  }
}
