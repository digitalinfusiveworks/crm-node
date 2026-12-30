/**
 * Google PageSpeed Insights (Lighthouse) integration. Lab numbers come from the Lighthouse run Google
 * performs against the PUBLIC address (so a localhost site cannot be measured); field numbers are real-user
 * data from the Chrome UX Report and exist only for pages with enough traffic. The two are kept apart and
 * labelled, and nothing is ever invented when the provider leaves a value out.
 */
export interface PsiResult {
  strategy: 'mobile' | 'desktop';
  ok: boolean;
  fetchedAt: string;
  score?: number;
  lab: { lcpMs?: number; cls?: number; tbtMs?: number; fcpMs?: number; speedIndexMs?: number; ttfbMs?: number };
  field: { lcpMs?: number; inpMs?: number; cls?: number; category?: string };
  meta: { lighthouseVersion?: string; finalUrl?: string; fetchTime?: string };
  error?: string;
}

const ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';

export function pagespeedConfigured(): boolean { return !!process.env.PAGESPEED_API_KEY; }

// Google's free, key-less allowance is small and shared; one audit of every page (two calls per page) can use up a day's worth.
// Once Google says "quota", every further call in the same run would also be refused, so PageSpeed is paused for a while
// instead of being called hundreds more times, and the reason is shown in plain language rather than as Google's raw message
// (which includes an internal project number).
const PAUSE_MS = 60 * 60 * 1000;
let pausedUntil = 0;
export const pagespeedPausedUntil = (): number => pausedUntil;
export const resetPagespeedPause = (): void => { pausedUntil = 0; };
const isQuotaError = (status: number, message: string): boolean => status === 429 || /quota|rate.?limit|RESOURCE_EXHAUSTED|too many requests/i.test(message);
const quotaMessage = (): string => (pagespeedConfigured()
  ? "The PageSpeed daily quota for your API key has been used up. Performance checks will resume when it resets (or raise the quota in Google Cloud)."
  : "Google's free PageSpeed allowance has been used up. Add your own PAGESPEED_API_KEY to the backend .env (a free key from Google gives a much larger daily limit), or try again later.");
/** Show a stored or provider error in plain language: quota errors get the helpful explanation, keys are masked, length is capped. */
export function friendlyPagespeedError(raw: string): string {
  const text = String(raw || '').replace(/key=[^&\s]+/gi, 'key=…').trim();
  if (!text) return '';
  if (isQuotaError(0, text)) return quotaMessage();
  return text.length > 300 ? `${text.slice(0, 297)}…` : text;
}

const num = (v: any): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function parsePsiResponse(strategy: 'mobile' | 'desktop', json: any): PsiResult {
  const lh = json?.lighthouseResult || {};
  const audits = lh.audits || {};
  const field = json?.loadingExperience?.metrics || {};
  const score = num(lh.categories?.performance?.score);
  const clsField = num(field.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile);
  return {
    strategy,
    ok: score !== undefined || Object.keys(audits).length > 0,
    fetchedAt: new Date().toISOString(),
    score: score !== undefined ? Math.round(score * 100) : undefined,
    lab: {
      lcpMs: num(audits['largest-contentful-paint']?.numericValue),
      cls: num(audits['cumulative-layout-shift']?.numericValue),
      tbtMs: num(audits['total-blocking-time']?.numericValue),
      fcpMs: num(audits['first-contentful-paint']?.numericValue),
      speedIndexMs: num(audits['speed-index']?.numericValue),
      ttfbMs: num(audits['server-response-time']?.numericValue),
    },
    field: {
      lcpMs: num(field.LARGEST_CONTENTFUL_PAINT_MS?.percentile),
      inpMs: num(field.INTERACTION_TO_NEXT_PAINT?.percentile),
      // CrUX reports CLS ×100 as an integer percentile.
      cls: clsField !== undefined ? clsField / 100 : undefined,
      category: typeof json?.loadingExperience?.overall_category === 'string' ? json.loadingExperience.overall_category : undefined,
    },
    meta: { lighthouseVersion: lh.lighthouseVersion, finalUrl: lh.finalUrl || lh.finalDisplayedUrl, fetchTime: lh.fetchTime },
  };
}

export async function runPageSpeed(url: string, strategy: 'mobile' | 'desktop', timeoutMs = 70000): Promise<PsiResult> {
  const empty: PsiResult = { strategy, ok: false, fetchedAt: new Date().toISOString(), lab: {}, field: {}, meta: {} };
  if (Date.now() < pausedUntil) return { ...empty, error: quotaMessage() };
  const key = process.env.PAGESPEED_API_KEY;
  const qs = new URLSearchParams({ url, strategy, category: 'performance' });
  if (key) qs.set('key', key);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${ENDPOINT}?${qs.toString()}`, { signal: ctl.signal });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const reason = json?.error?.message || `HTTP ${res.status}`;
      if (isQuotaError(res.status, String(reason))) { pausedUntil = Date.now() + PAUSE_MS; return { ...empty, error: quotaMessage() }; }
      // Never echo the key back, even if the provider's message happens to contain the request URL.
      return { ...empty, error: String(reason).replace(/key=[^&\s]+/gi, 'key=…').slice(0, 300) };
    }
    const parsed = parsePsiResponse(strategy, json);
    return parsed.ok ? parsed : { ...parsed, error: 'PageSpeed returned no performance data for this page' };
  } catch (err: any) {
    return { ...empty, error: err?.name === 'AbortError' ? 'PageSpeed did not answer in time' : String(err?.message || err).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}
