/**
 * RUN_JOBS decides whether THIS process runs the scheduled jobs and background
 * workers (cron reminders, email outbox, billing jobs, webhook queue, ...).
 *
 * Default true, so one process does everything (today's single container).
 * When the API and the jobs are split into two containers from the same image,
 * the API container sets RUN_JOBS=false and the worker container RUN_JOBS=true,
 * so no job ever runs twice (duplicate emails, double billing runs).
 */
export function jobsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.RUN_JOBS ?? 'true').trim().toLowerCase() !== 'false';
}
