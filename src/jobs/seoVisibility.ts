import { runIfNeeded } from '../services/seoVisibility/service';

/**
 * Keeps sitemap.xml / robots.txt / llms.txt fresh.
 *  - every SEO_VISIBILITY_INTERVAL_SECONDS (default 30) it checks the "dirty" flag that blog/glossary changes set,
 *    and regenerates only when something changed;
 *  - once a day (and at startup if the files are missing/stale) it regenerates anyway, so a missed event can never
 *    leave the files wrong for long.
 * Safe with several instances: the generation switch is an atomic compare-and-set (see service.ts).
 * Set SEO_VISIBILITY_JOB_DISABLED=true on instances that should not run it.
 */
export function startSeoVisibilityJob(): { stop: () => void } {
  if (process.env.SEO_VISIBILITY_JOB_DISABLED === 'true') return { stop: () => undefined };
  const every = Math.max(5, Number(process.env.SEO_VISIBILITY_INTERVAL_SECONDS) || 30) * 1000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await runIfNeeded(); } catch (err) { console.error('[seo-visibility] job tick failed', err); } finally { running = false; }
  };
  const timer = setInterval(tick, every);
  timer.unref?.();
  setTimeout(tick, 2000).unref?.();
  return { stop: () => clearInterval(timer) };
}
