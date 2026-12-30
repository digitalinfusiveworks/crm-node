import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import mongoose from 'mongoose';
import Task from '../models/Task';
import Project from '../models/Project';
import Sprint from '../models/Sprint';
import TimeLog from '../models/TimeLog';
import Milestone from '../models/Milestone';
import FileAsset from '../models/FileAsset';
import { deleteObject } from '../services/s3Service';
import { createActivityNotification } from '../services/notificationService';
import { startOfISTDay, endOfISTDay, istDateKey } from '../utils/istDate';
import { sweepAutoTimers, splitRunningTimers, MAX_AUTO_TIMER_HOURS } from '../services/autoTimer';
import { refreshProjectProgress, refreshSubtaskCounters, recalcTaskLoggedHours } from '../services/projectHelpers';

/**
 * Cron jobs for the project management module. All follow the existing
 * src/jobs pattern (node-cron, started from index.ts).
 */

// ─── Due-date reminders ─────────────────────────────────────────────────────

/** Daily at 08:00 IST — tasks due tomorrow, and anything already overdue. */
export function startTaskDueReminderJob(): void {
  cron.schedule('30 2 * * *', async () => {   // 02:30 UTC = 08:00 IST
    try {
      const tomorrow = new Date(Date.now() + 86400000);
      const dueTomorrow = await Task.find({
        isDeleted: false,
        statusCategory: { $ne: 'done' },
        assigneeId: { $ne: null },
        dueDate: { $gte: startOfISTDay(tomorrow), $lte: endOfISTDay(tomorrow) },
      }).select('key title assigneeId workspaceId projectId').lean();

      for (const task of dueTomorrow) {
        if (await isSwitchedOff(task.workspaceId, 'projects.work')) continue;
        await createActivityNotification({
          workspaceId: String(task.workspaceId),
          baseRecipientIds: [String(task.assigneeId)],
          module: 'task',
          entityId: String(task._id),
          event: 'task_due_tomorrow',
          title: `Due tomorrow: ${task.key}`,
          message: `"${task.title}" is due tomorrow`,
          link: `/dashboard/projects?openId=${task.projectId}&task=${task._id}`,
        });
      }

      const overdue = await Task.find({
        isDeleted: false,
        statusCategory: { $ne: 'done' },
        assigneeId: { $ne: null },
        dueDate: { $ne: null, $lt: startOfISTDay(new Date()) },
      }).select('key title assigneeId workspaceId projectId').lean();

      // One digest per person rather than one ping per overdue task — the
      // fastest way to get a tool muted is to send twelve notifications at once.
      const byAssignee = new Map<string, any[]>();
      for (const t of overdue) {
        if (await isSwitchedOff(t.workspaceId, 'projects.work')) continue;
        const key = `${t.workspaceId}:${t.assigneeId}`;
        (byAssignee.get(key) || byAssignee.set(key, []).get(key)!).push(t);
      }
      for (const [key, tasks] of byAssignee) {
        const [workspaceId, assigneeId] = key.split(':');
        await createActivityNotification({
          workspaceId,
          baseRecipientIds: [assigneeId],
          module: 'task',
          entityId: String(tasks[0]._id),
          event: 'tasks_overdue',
          title: `${tasks.length} overdue task${tasks.length === 1 ? '' : 's'}`,
          message: tasks.length === 1
            ? `"${tasks[0].title}" is past its due date`
            : `${tasks.length} of your tasks are past their due date`,
          link: `/dashboard/my-tasks`,
        });
      }

      console.log(`[taskDueReminder] ${dueTomorrow.length} due tomorrow, ${byAssignee.size} overdue digests`);
    } catch (err) {
      console.error('[taskDueReminder]', err);
    }
  });
  console.log('Task due-reminder job scheduled (08:00 IST daily)');
}

// ─── Idle timer guard ───────────────────────────────────────────────────────

/**
 * Hourly. Auto-stops any timer running longer than MAX_TIMER_HOURS.
 *
 * Without this, somebody forgets to stop a Friday-afternoon timer and Monday's
 * report shows a 68-hour day — which then has to be found and corrected by
 * hand, usually after it has already gone into an invoice.
 */
const MAX_TIMER_HOURS = 12;

export function startIdleTimerGuardJob(): void {
  cron.schedule('5 * * * *', async () => {
    try {
      const cutoff = new Date(Date.now() - MAX_TIMER_HOURS * 3600000);
      // Automatic timers follow the task's status and are stopped by it, never by this guard.
      const stale = await TimeLog.find({ endedAt: null, isDeleted: false, source: { $ne: 'auto' }, startedAt: { $lt: cutoff } });

      for (const log of stale) {
        // Capped at the limit rather than the real elapsed time — the hours
        // after the limit are certainly not work, and inventing them would be
        // worse than truncating.
        log.endedAt = new Date(log.startedAt.getTime() + MAX_TIMER_HOURS * 3600000);
        log.durationMinutes = MAX_TIMER_HOURS * 60;
        log.autoStopped = true;
        log.status = 'draft';
        log.description = [log.description, `(auto-stopped after ${MAX_TIMER_HOURS}h — please correct)`]
          .filter(Boolean).join(' ');
        await log.save();
        // The task's cached logged hours must include the capped entry.
        if (log.taskId) await recalcTaskLoggedHours(log.taskId);

        await createActivityNotification({
          workspaceId: String(log.workspaceId),
          baseRecipientIds: [String(log.memberId)],
          module: 'project',
          entityId: String(log.projectId),
          event: 'timer_auto_stopped',
          title: 'A timer was auto-stopped',
          message: `Your timer ran for over ${MAX_TIMER_HOURS} hours and was stopped. Please check the entry.`,
          link: `/dashboard/timesheet`,
        });
      }

      if (stale.length) console.log(`[idleTimerGuard] auto-stopped ${stale.length} timer(s)`);
    } catch (err) {
      console.error('[idleTimerGuard]', err);
    }
  });
  console.log('Idle-timer guard job scheduled (hourly)');
}

// ─── Sprint end reminder ────────────────────────────────────────────────────

export function startSprintEndReminderJob(): void {
  cron.schedule('0 3 * * *', async () => {   // 08:30 IST
    try {
      const today = new Date();
      const ending = await Sprint.find({
        status: 'active', isDeleted: false,
        endDate: { $gte: startOfISTDay(today), $lte: endOfISTDay(today) },
      }).lean();

      for (const sprint of ending) {
        if (await isSwitchedOff(sprint.workspaceId, 'projects.work.projects')) continue;
        const project = await Project.findById(sprint.projectId).select('members ownerId name').lean();
        if (!project) continue;
        const incomplete = await Task.countDocuments({ sprintId: sprint._id, isDeleted: false, statusCategory: { $ne: 'done' } });

        await createActivityNotification({
          workspaceId: String(sprint.workspaceId),
          baseRecipientIds: [String(project.ownerId), ...(project.members || []).map((m: any) => String(m.memberId))],
          module: 'project',
          entityId: String(sprint.projectId),
          event: 'sprint_ending',
          title: `Sprint ends today: ${sprint.name}`,
          message: incomplete
            ? `"${sprint.name}" ends today with ${incomplete} task(s) still open`
            : `"${sprint.name}" ends today — everything is done`,
          link: `/dashboard/projects?openId=${sprint.projectId}&view=sprints`,
        });
      }

      if (ending.length) console.log(`[sprintEndReminder] ${ending.length} sprint(s) ending today`);
    } catch (err) {
      console.error('[sprintEndReminder]', err);
    }
  });
  console.log('Sprint end-reminder job scheduled (08:30 IST daily)');
}

// ─── Cached-counter reconcile ───────────────────────────────────────────────

/**
 * Nightly. `progress`, `subtaskCount` and `loggedHours` are also updated on
 * write; this catches drift from failed partial writes and from anything that
 * bypassed the controllers.
 */
export function startProjectProgressRecalcJob(): void {
  cron.schedule('0 19 * * *', async () => {   // 00:30 IST
    try {
      const projects = await Project.find({ isDeleted: false }).select('_id').lean();
      for (const p of projects) await refreshProjectProgress(p._id);

      const parents = await Task.find({ isDeleted: false, subtaskCount: { $gt: 0 } }).select('_id').lean();
      for (const t of parents) await refreshSubtaskCounters(t._id);

      // Milestones whose date has passed without being marked reached.
      const missed = await Milestone.updateMany(
        { isDeleted: false, status: 'upcoming', dueDate: { $lt: startOfISTDay(new Date()) } },
        { status: 'missed' },
      );

      console.log(`[projectProgressRecalc] ${projects.length} projects, ${parents.length} parents, ${missed.modifiedCount ?? 0} milestones marked missed`);
    } catch (err) {
      console.error('[projectProgressRecalc]', err);
    }
  });
  console.log('Project progress recalc job scheduled (00:30 IST daily)');
}

// ─── File cleanup ───────────────────────────────────────────────────────────

/**
 * Daily reaper for abandoned uploads.
 *
 * Two kinds of orphan accumulate and both silently eat the storage quota:
 * `pending` assets whose bytes never arrived (cancelled upload, closed tab),
 * and confirmed comment attachments where the comment was never posted.
 *
 * It deletes the S3 OBJECT as well as the record — a reaper that only cleans
 * the database leaves you paying for bytes forever.
 */
const PENDING_TTL_HOURS = 24;
const UNCLAIMED_TTL_DAYS = 7;

export function startFileCleanupJob(): void {
  cron.schedule('0 20 * * *', async () => {   // 01:30 IST
    try {
      const pendingCutoff = new Date(Date.now() - PENDING_TTL_HOURS * 3600000);
      const stalePending = await FileAsset.find({
        status: 'pending',
        createdAt: { $lt: pendingCutoff },
      }).select('_id key').lean();

      for (const f of stalePending) {
        try { await deleteObject(f.key); } catch { /* object may never have landed */ }
        await FileAsset.updateOne({ _id: f._id }, { status: 'deleted' });
      }

      const unclaimedCutoff = new Date(Date.now() - UNCLAIMED_TTL_DAYS * 86400000);
      const unclaimed = await FileAsset.find({
        status: 'confirmed',
        module: 'commentAttachment',
        entityId: null,
        createdAt: { $lt: unclaimedCutoff },
      }).select('_id key').lean();

      for (const f of unclaimed) {
        try { await deleteObject(f.key); } catch (e) { console.error('[fileCleanup] S3 delete failed', e); }
        await FileAsset.updateOne({ _id: f._id }, { status: 'deleted' });
      }

      console.log(`[fileCleanup] ${stalePending.length} stale pending, ${unclaimed.length} unclaimed comment attachments removed`);
    } catch (err) {
      console.error('[fileCleanup]', err);
    }
  });
  console.log('File cleanup job scheduled (01:30 IST daily)');
}

// ─── Automatic task clocks ──────────────────────────────────────────────────

export function startAutoTimerJobs(): void {
  const tz = { timezone: 'Asia/Kolkata' };

  // Every 5 minutes: 12-hour cap and the end of night shifts.
  cron.schedule('*/5 * * * *', async () => {
    try {
      const capped = await sweepAutoTimers();
      for (const log of capped) {
        await createActivityNotification({
          workspaceId: String(log.workspaceId),
          baseRecipientIds: [String(log.memberId)],
          module: 'project',
          entityId: String(log.projectId),
          event: 'timer_auto_stopped',
          title: 'A timer was auto-stopped',
          message: `Your task clock ran for ${MAX_AUTO_TIMER_HOURS} hours and was stopped. Please check the entry.`,
          link: `/dashboard/timesheet`,
        });
      }
    } catch (err) {
      console.error('[autoTimerSweep]', err);
    }
  }, tz);

  cron.schedule('0 0 * * *', async () => {
    try { await splitRunningTimers(); } catch (err) { console.error('[autoTimerSplit]', err); }
  }, tz);

  console.log('Automatic timer jobs scheduled');
}

export function startProjectManagementJobs(): void {
  startAutoTimerJobs();
  startTaskDueReminderJob();
  startIdleTimerGuardJob();
  startSprintEndReminderJob();
  startProjectProgressRecalcJob();
  startFileCleanupJob();
}