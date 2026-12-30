import cron from 'node-cron';
import Todo from '../models/Todo';
import Note from '../models/Note';
import TimesheetEntry from '../models/TimesheetEntry';
import TeamMember from '../models/TeamMember';
import { createActivityNotification } from '../services/notificationService';
import { queueEmailsForNotification } from '../services/emailNotificationService';

export const TRASH_DAYS = 30;
export const REMOVED_MEMBER_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Sends each due to-do reminder once. Claiming the row (reminderSentAt null →
 * now) is atomic, so two instances can't both send it.
 */
export async function sendTodoReminders(now = new Date()): Promise<number> {
  let sent = 0;
  for (let i = 0; i < 500; i++) {
    const todo = await Todo.findOneAndUpdate(
      { remindAt: { $ne: null, $lte: now }, reminderSentAt: null, done: false, isDeleted: false },
      { reminderSentAt: now },
      { returnDocument: 'after', timestamps: false },
    ).lean();
    if (!todo) break;
    try {
      if (todo.ownerModel === 'TeamMember' && !(await TeamMember.exists({ _id: todo.ownerId, isDeleted: false }))) continue;
      const notification = await createActivityNotification({
        workspaceId: String(todo.workspaceId),
        baseRecipientIds: [String(todo.ownerId)],
        module: 'todo',
        event: 'todo_reminder',
        title: 'To-do reminder',
        message: todo.title,
        link: `/dashboard/utility/todos?todo=${todo._id}`,
        emailCopy: false,
      });
      // The email never carries the to-do's text: it is private and emails are logged.
      if (notification && todo.emailReminder) {
        void queueEmailsForNotification(Object.assign(notification.toObject(), {
          title: 'You have a to-do reminder',
          message: 'You have a to-do reminder',
        }) as any);
      }
      sent++;
    } catch (err) {
      console.error('[todo-reminder]', todo._id, err);
    }
  }
  return sent;
}

/** Empties old trash, and removes what long-gone team members left behind. */
export async function purgeUtilityData(now = new Date()): Promise<void> {
  const trashBefore = new Date(now.getTime() - TRASH_DAYS * DAY_MS);
  await Promise.all([
    Todo.deleteMany({ isDeleted: true, deletedAt: { $lte: trashBefore } }),
    Note.deleteMany({ isDeleted: true, deletedAt: { $lte: trashBefore } }),
    TimesheetEntry.deleteMany({ isDeleted: true, deletedAt: { $lte: trashBefore } }),
  ]);
  const gone = await TeamMember.find({
    isDeleted: true, deletedAt: { $lte: new Date(now.getTime() - REMOVED_MEMBER_DAYS * DAY_MS) },
  }).distinct('_id');
  if (gone.length) {
    await Promise.all([
      Todo.deleteMany({ ownerId: { $in: gone } }),
      Note.deleteMany({ ownerId: { $in: gone } }),
    ]);
  }
}

export function startUtilityJobs(): void {
  cron.schedule('*/5 * * * *', () => {
    sendTodoReminders().catch((err) => console.error('[todo-reminder] failed', err));
  });
  cron.schedule('30 3 * * *', () => {
    purgeUtilityData().catch((err) => console.error('[utility-purge] failed', err));
  }, { timezone: 'Asia/Kolkata' });
}
