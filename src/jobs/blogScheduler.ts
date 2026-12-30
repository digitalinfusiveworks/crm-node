import { publishDuePosts, PublishDueResult } from '../services/blogScheduler';

/**
 * Blog scheduler job: publishes scheduled posts when their time comes.
 *
 *  - Runs once immediately at startup (catches up on anything that became due while the server was down),
 *    then every BLOG_SCHEDULER_INTERVAL_SECONDS (default 30).
 *  - Never overlaps with itself: the next run is scheduled only after the previous one finishes.
 *  - Safe with several instances: publishing is an atomic claim in the database (see services/blogScheduler.ts).
 *    Set BLOG_SCHEDULER_DISABLED=true on instances that should not run it.
 *  - A small random jitter (±10%) keeps several instances from always waking at the same instant.
 *  - Timers are unref'd so they never keep the process alive on shutdown.
 */

export interface BlogSchedulerOptions {
  intervalMs: number;
  run?: () => Promise<PublishDueResult>;
  // Injectable so the behaviour can be tested without real waiting.
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  random?: () => number;
  log?: (message: string) => void;
  logError?: (message: string, err: unknown) => void;
}

export interface BlogScheduler {
  start(): void;
  stop(): void;
  /** One check, outside the timer. Returns false if a check was already in progress. */
  tick(): Promise<boolean>;
}

export function createBlogScheduler(opts: BlogSchedulerOptions): BlogScheduler {
  const run = opts.run ?? (() => publishDuePosts());
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t: unknown) => clearTimeout(t as any));
  const random = opts.random ?? Math.random;
  const log = opts.log ?? ((m: string) => console.log(m));
  const logError = opts.logError ?? ((m: string, e: unknown) => console.error(m, e));

  let timer: unknown = null;
  let running = false;
  let stopped = true;

  async function tick(): Promise<boolean> {
    if (running) return false; // never overlap
    running = true;
    try {
      const r = await run();
      if (r.published > 0) log(`[blogScheduler] published ${r.published} post(s): ${r.slugs.join(', ')}`);
      if (r.failed > 0) logError('[blogScheduler] run finished with errors', new Error(`${r.failed} failure(s)`));
    } catch (err) {
      logError('[blogScheduler] run failed', err); // keep going: the next run may succeed
    } finally {
      running = false;
    }
    return true;
  }

  function scheduleNext(): void {
    if (stopped) return;
    const jitter = 0.9 + random() * 0.2; // 0.9 .. 1.1
    timer = setTimer(() => { void loop(); }, Math.max(1, Math.round(opts.intervalMs * jitter)));
    (timer as any)?.unref?.();
  }

  async function loop(): Promise<void> {
    if (stopped) return;
    await tick();
    scheduleNext();
  }

  return {
    start() {
      if (!stopped) return; // idempotent
      stopped = false;
      void loop(); // first check right away = startup catch-up
    },
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
    tick,
  };
}

/** BLOG_SCHEDULER_INTERVAL_SECONDS: default 30, never below 5 (hammering the database) or above 3600 (posts would go live very late). */
export function resolveIntervalSeconds(raw: string | undefined): number {
  const n = Number(raw);
  const value = Number.isFinite(n) && n > 0 ? n : 30;
  return Math.min(3600, Math.max(5, value));
}

/** Called once from index.ts after the database is connected. */
export function startBlogSchedulerJob(): BlogScheduler | null {
  if (String(process.env.BLOG_SCHEDULER_DISABLED || '').toLowerCase() === 'true') {
    console.log('[blogScheduler] disabled by BLOG_SCHEDULER_DISABLED');
    return null;
  }
  const seconds = resolveIntervalSeconds(process.env.BLOG_SCHEDULER_INTERVAL_SECONDS);
  const scheduler = createBlogScheduler({ intervalMs: seconds * 1000 });
  scheduler.start();
  console.log(`[blogScheduler] started (checks every ${seconds}s)`);
  return scheduler;
}
