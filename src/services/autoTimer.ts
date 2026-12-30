import TimeLog from '../models/TimeLog';
import Task from '../models/Task';
import Project from '../models/Project';
import { istDateKey, startOfISTDay, endOfISTDay } from '../utils/istDate';
import { isTimeTrackingEnabled } from '../utils/quotas';
import { recalcTaskLoggedHours } from './projectHelpers';
import { resolveReviewer } from './timeReview';
import { getAvailability } from './availability';
import type { TimeLogStopReason } from '../models/TimeLog';

/**
 * Automatic time tracking.
 *
 * Nobody starts, stops or logs time by hand. A task's timer follows its status:
 *
 *   - it RUNS while the task sits in a working column (In Progress, or a custom
 *     column that counts as in-progress), for the task's assignee;
 *   - it STOPS the moment the task moves anywhere else: Backlog / To Do,
 *     In Review, QA, Done, Cancelled ... or loses its assignee, or is deleted;
 *   - it only runs while the assignee is AVAILABLE (services/availability.ts):
 *     check-out, leave, holidays and weekly offs stop it, check-in resumes it,
 *     it is split at midnight IST and capped at MAX_AUTO_TIMER_HOURS.
 *
 * `syncAutoTimer(taskId)` is idempotent: it looks at the task as it is NOW and
 * makes the running timer match. Every place that changes a task's status,
 * assignee, project or deleted-flag just calls it afterwards - there is no
 * "transition" logic to get out of step.
 *
 * Silent by design: no notification, no UI prompt. Only the owner and Admins
 * can read the resulting time (see routes/timeLogs.ts).
 *
 * Approval: when the project asks for time approval (settings.requireTimeApproval)
 * an entry goes to the person's approver the moment its clock stops, and shows up
 * in Time Approvals for the owner / Admins to approve or reject (a rejection needs
 * a reason). Otherwise it is approved straight away.
 */

/**
 * Columns that are "in progress" by category but where the work is waiting on
 * someone else, so the clock should NOT run. Matched on the column key, which
 * is the label lower-cased with non-alphanumerics turned into "_".
 */
export const TIMER_PAUSE_STATUS_KEYS = new Set([
  'in_review', 'review', 'code_review', 'qa', 'qa_done', 'testing', 'in_stage', 'staging',
  'blocked', 'on_hold', 'waiting', 'waiting_for_client',
]);

/** Does the clock run while a task is in this column? */
export function timerRunsInStatus(status?: { key?: string; category?: string } | null): boolean {
  if (!status) return false;
  return status.category === 'in_progress' && !TIMER_PAUSE_STATUS_KEYS.has(String(status.key));
}

export const MAX_AUTO_TIMER_HOURS = 12;

/** First instant of the IST day after the one containing `d`. */
const nextMidnight = (d: Date): Date => new Date(endOfISTDay(d).getTime() + 1);
const minutesBetween = (a: Date, b: Date): number => Math.round((b.getTime() - a.getTime()) / 60000);

/** Give a stopped entry its approval state: to the approver, or straight to approved. */
async function settle(log: any, now: Date): Promise<void> {
  const project: any = await Project.findById(log.projectId).select('settings.requireTimeApproval').lean();
  if (project?.settings?.requireTimeApproval) {
    const reviewer = await resolveReviewer(String(log.workspaceId), log.memberId, log.memberModel);
    log.status = 'submitted';
    log.submittedAt = now;
    log.reviewerId = reviewer.id;
    log.reviewerModel = reviewer.model;
    log.reviewNote = null;
    log.reviewedAt = null;
  } else {
    log.status = 'approved';
  }
}

/**
 * Close a running entry at `end`, one entry per IST day. Anything under a minute
 * (a card dragged across and straight back) is thrown away, except after an auto
 * check-out, where the empty entry is kept so it can be corrected.
 */
export async function stopLog(log: any, end: Date, reason: TimeLogStopReason = 'status'): Promise<void> {
  const startedAt = new Date(log.startedAt);
  const stopAt = end < startedAt ? startedAt : end;

  if (minutesBetween(startedAt, stopAt) < 1) {
    log.endedAt = stopAt;
    log.durationMinutes = 0;
    log.stopReason = reason;
    if (reason === 'auto_checkout') {
      await settle(log, stopAt);
    } else {
      log.isDeleted = true;
      log.deletedAt = stopAt;
    }
    await log.save();
    return;
  }

  const firstEnd = nextMidnight(startedAt) < stopAt ? nextMidnight(startedAt) : stopAt;
  log.endedAt = firstEnd;
  log.durationMinutes = minutesBetween(startedAt, firstEnd);
  log.stopReason = firstEnd < stopAt ? 'day_split' : reason;
  await settle(log, stopAt);
  await log.save();

  let from = firstEnd;
  while (from < stopAt) {
    const to = nextMidnight(from) < stopAt ? nextMidnight(from) : stopAt;
    const minutes = minutesBetween(from, to);
    if (minutes >= 1) {
      const next: any = new TimeLog({
        workspaceId: log.workspaceId,
        projectId: log.projectId,
        taskId: log.taskId,
        memberId: log.memberId,
        memberModel: log.memberModel,
        dateKey: istDateKey(from),
        startedAt: from,
        endedAt: to,
        durationMinutes: minutes,
        billable: log.billable,
        source: log.source,
        stopReason: to < stopAt ? 'day_split' : reason,
      });
      await settle(next, stopAt);
      await next.save();
    }
    from = to;
  }
}

async function runSync(taskId: any): Promise<void> {
  const now = new Date();
  const touched = new Set<string>();   // tasks whose cached logged hours need recomputing

  const task: any = await Task.findById(taskId)
    .select('workspaceId projectId status assigneeId assigneeModel isDeleted').lean();
  const open: any[] = await TimeLog.find({ taskId, endedAt: null, isDeleted: false, source: 'auto' });

  // Should a clock be running for this task right now, and for whom?
  let inWorkingColumn = false;
  let want = false;
  let project: any = null;
  if (task && !task.isDeleted && task.assigneeId) {
    project = await Project.findById(task.projectId)
      .select('taskStatuses settings billing isDeleted isArchived').lean();
    if (project && !project.isDeleted && !project.isArchived && project.settings?.enableTimeTracking
        && (await isTimeTrackingEnabled(String(task.workspaceId)))) {
      const meta = (project.taskStatuses || []).find((s: any) => s.key === task.status);
      inWorkingColumn = timerRunsInStatus(meta);
    }
    if (inWorkingColumn) {
      want = (await getAvailability(task.workspaceId, task.assigneeId, task.assigneeModel || 'TeamMember', now)).available;
    }
  }

  // Leaving the working column releases the 12-hour cap: moving back in starts a clock again.
  if (!inWorkingColumn) {
    await TimeLog.updateMany({ taskId, stopReason: 'cap' }, { stopReason: 'status' });
  }

  // Keep a running entry only if it is for the same person on the same project.
  const keep = want
    ? open.find((l) => String(l.memberId) === String(task.assigneeId) && String(l.projectId) === String(task.projectId))
    : null;

  for (const log of open) {
    if (log === keep) continue;
    await stopLog(log, now);
    touched.add(String(log.taskId));
  }

  if (want && !keep && !(await TimeLog.exists({ taskId: task._id, memberId: task.assigneeId, stopReason: 'cap', isDeleted: false }))) {
    // One running timer per person (a database rule): finish whatever else the
    // assignee had running - e.g. the previous task they were on.
    const others: any[] = await TimeLog.find({ memberId: task.assigneeId, endedAt: null, isDeleted: false });
    for (const log of others) {
      await stopLog(log, now);
      if (log.taskId) touched.add(String(log.taskId));
    }
    try {
      await TimeLog.create({
        workspaceId: task.workspaceId,
        projectId: task.projectId,
        taskId: task._id,
        memberId: task.assigneeId,
        memberModel: task.assigneeModel || 'TeamMember',
        dateKey: istDateKey(now),
        startedAt: now,
        endedAt: null,
        durationMinutes: 0,
        billable: project?.billing?.billable ?? false,
        source: 'auto',
        // Still running: it is judged when the clock stops (see stopLog).
        status: project?.settings?.requireTimeApproval ? 'draft' : 'approved',
      });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;   // lost a race with another start for the same person - fine
    }
  }

  for (const id of touched) await recalcTaskLoggedHours(id);
}

/**
 * Make the running timer match the task's current state. Never throws: a
 * timer problem must not fail the status change that triggered it.
 */
export async function syncAutoTimer(taskId: any): Promise<void> {
  if (!taskId) return;
  try {
    await runSync(taskId);
  } catch (err) {
    console.error('[autoTimer]', err);
  }
}

/** Same, for several tasks (a task and its subtasks, or a bulk edit). */
export async function syncAutoTimers(taskIds: any[]): Promise<void> {
  for (const id of new Set(taskIds.filter(Boolean).map(String))) await syncAutoTimer(id);
}

/** Stop a person's running clock (check-out, leave). Never throws. */
export async function stopAutoTimersForMember(memberId: any, at: Date, reason: TimeLogStopReason): Promise<void> {
  try {
    const open: any[] = await TimeLog.find({ memberId, endedAt: null, isDeleted: false, source: 'auto' });
    for (const log of open) {
      await stopLog(log, at, reason);
      if (log.taskId) await recalcTaskLoggedHours(log.taskId);
    }
  } catch (err) {
    console.error('[autoTimer/stopForMember]', err);
  }
}

/** On check-in: start the clock on the most recently updated In Progress task. Never throws. */
export async function resumeAutoTimerForMember(workspaceId: any, memberId: any): Promise<void> {
  try {
    const tasks = await Task.find({ workspaceId, assigneeId: memberId, statusCategory: 'in_progress', isDeleted: false })
      .sort({ updatedAt: -1 }).limit(20).select('_id').lean();
    for (const t of tasks) {
      if (await TimeLog.exists({ memberId, endedAt: null, isDeleted: false })) return;
      await syncAutoTimer(t._id);
    }
  } catch (err) {
    console.error('[autoTimer/resume]', err);
  }
}

/** 00:00 IST: close yesterday's running entries and carry on those still allowed to run. */
export async function splitRunningTimers(now: Date = new Date()): Promise<number> {
  const open: any[] = await TimeLog.find({ endedAt: null, isDeleted: false, source: 'auto', startedAt: { $lt: startOfISTDay(now) } });
  for (const log of open) {
    try {
      const { available } = await getAvailability(log.workspaceId, log.memberId, log.memberModel, now);
      await stopLog(log, startOfISTDay(now), 'day_split');
      if (log.taskId) {
        await recalcTaskLoggedHours(log.taskId);
        if (available) await syncAutoTimer(log.taskId);
      }
    } catch (err) {
      console.error('[autoTimer/split]', err);
    }
  }
  return open.length;
}

/**
 * Every few minutes: cap forgotten clocks and close night-shift windows.
 * Returns the entries that hit the cap, so the caller can tell their owners.
 */
export async function sweepAutoTimers(now: Date = new Date()): Promise<any[]> {
  const capped: any[] = [];
  const open: any[] = await TimeLog.find({ endedAt: null, isDeleted: false, source: 'auto' });
  for (const log of open) {
    try {
      // The cap counts the whole unbroken run, including parts split off at midnight.
      let runStart = new Date(log.startedAt);
      for (;;) {
        const prev: any = await TimeLog.findOne({
          memberId: log.memberId, taskId: log.taskId, stopReason: 'day_split', endedAt: runStart, isDeleted: false,
        }).select('startedAt').lean();
        if (!prev) break;
        runStart = new Date(prev.startedAt);
      }
      const capAt = new Date(runStart.getTime() + MAX_AUTO_TIMER_HOURS * 3600000);

      let stopAt: Date | null = null;
      let reason: TimeLogStopReason = 'cap';
      if (now >= capAt) stopAt = capAt;
      else if (log.memberModel === 'TeamMember') {
        const startWindow = await getAvailability(log.workspaceId, log.memberId, log.memberModel, new Date(log.startedAt));
        if (startWindow.windowEnd && now >= startWindow.windowEnd) { stopAt = startWindow.windowEnd; reason = 'auto_checkout'; }
      }
      if (!stopAt) continue;

      log.autoStopped = true;
      await stopLog(log, stopAt, reason);
      if (log.taskId) await recalcTaskLoggedHours(log.taskId);
      if (reason === 'cap') capped.push(log);
    } catch (err) {
      console.error('[autoTimer/sweep]', err);
    }
  }
  return capped;
}
