import JobRun, { JobType } from '../models/JobRun';

/**
 * In-process async job runner (spec §23) — see models/JobRun.ts header for
 * why this is in-process rather than a real queue. `runJob` creates the
 * JobRun row synchronously (so the controller can return its id right
 * away), then runs `work` on the next tick via `setImmediate` so the HTTP
 * response is never blocked on the actual work, updating status/progress/
 * result as it goes. A crash inside `work` is caught and recorded as
 * FAILED rather than left QUEUED forever.
 */

export async function startJob(
  workspaceId: any,
  type: JobType,
  input: unknown,
  actorId: any,
  actorModel: 'User' | 'TeamMember',
  work: (job: { setProgress: (n: number) => Promise<void> }) => Promise<unknown>
): Promise<{ jobId: any }> {
  const job = await JobRun.create({ workspaceId, type, status: 'QUEUED', input, createdBy: actorId, createdByModel: actorModel });

  setImmediate(async () => {
    try {
      await JobRun.updateOne({ _id: job._id }, { $set: { status: 'PROCESSING', startedAt: new Date() } });
      const setProgress = async (n: number) => { await JobRun.updateOne({ _id: job._id }, { $set: { progress: Math.max(0, Math.min(100, n)) } }); };
      const result = await work({ setProgress });
      await JobRun.updateOne({ _id: job._id }, { $set: { status: 'COMPLETED', progress: 100, result, finishedAt: new Date() } });
    } catch (err: any) {
      console.error('[jobQueue]', type, err);
      await JobRun.updateOne({ _id: job._id }, { $set: { status: 'FAILED', error: err?.message || 'Job failed', finishedAt: new Date() } })
        .catch((e) => console.error('[jobQueue] could not record the failure of', String(job._id), e)); // nobody awaits this: a rejection here would take the whole process down
    }
  });

  return { jobId: job._id };
}
