// Sends the two appointment reminders (8 AM on the day, and 1 hour before) to
//   1. the person who booked (email only), and
//   2. the team side — the form's creator (the same person who gets the
//      "New appointment booked" alert), plus the assignee once the booking has
//      been converted to a lead — as an in-app notification + email.
//
// Why a scanner instead of queuing future-dated emails at booking time:
// bookings get cancelled and rescheduled. Deciding at send time means a
// cancelled booking simply stops getting emails, and a rescheduled one is
// re-armed automatically (the dedupe key contains the slot start time).
// Email credits are only used when a reminder is actually queued.
//
// Runs every 5 minutes. Queued rows are delivered by jobs/emailOutboxWorker.ts
// (every ~15s), so a reminder lands within ~5 minutes of its target time.
import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from 'node-cron';
import AppointmentSubmission from '../models/AppointmentSubmission';
import AppointmentForm from '../models/AppointmentForm';
import Lead from '../models/Lead';
import { dueReminders, formatSlot } from '../services/appointmentReminders';
import { queueAppointmentReminder, buildSubmissionSummary, findSubmitterName } from '../services/emailNotificationService';
import { createActivityNotification } from '../services/notificationService';

// The morning reminder is at most ~16h before a slot; look a day and a bit ahead.
const LOOKAHEAD_MS = 30 * 60 * 60 * 1000;
const MAX_PER_RUN = 2000;

let running = false;

/** In-app notification + email to the team side. Claimed atomically first, so a tick never notifies twice. */
async function notifyTeam(
  s: any, form: any, kind: 'morning' | 'oneHour', tz: string | undefined, assigneeByLead: Map<string, string | null>,
): Promise<void> {
  try {
    const marker = `${kind}:${new Date(s.bookedSlot.startAt).getTime()}`;
    const claimed = await AppointmentSubmission.updateOne(
      { _id: s._id, teamRemindersSent: { $ne: marker } },
      { $addToSet: { teamRemindersSent: marker } },
    );
    if (claimed.modifiedCount !== 1) return; // already sent (or another instance got it)

    const slot = formatSlot(s.bookedSlot.startAt, s.bookedSlot.endAt, tz);
    const who = findSubmitterName(form.fields, s.data || {}) || 'a visitor';
    const summary = buildSubmissionSummary(form.fields, s.data || {});
    const title = kind === 'morning'
      ? `Appointment today at ${slot.start} — ${who}`
      : `Appointment in 1 hour (${slot.start}) — ${who}`;
    const message = [
      kind === 'morning' ? 'You have an appointment today.' : 'An appointment starts in about 1 hour.',
      '',
      `When: ${slot.date}, ${slot.time} (${slot.tz})`,
      `Booked via: ${form.title || form.name}`,
      '',
      'Visitor details:',
      summary,
    ].join('\n');

    await createActivityNotification({
      workspaceId: String(form.workspaceId),
      baseRecipientIds: [String(form.creatorId), s.leadId ? assigneeByLead.get(String(s.leadId)) : null],
      module: 'appointmentForm',
      entityId: String(form._id),
      event: kind === 'morning' ? 'reminder-morning' : 'reminder-1h',
      title,
      message,
      link: `/dashboard/appointments/forms?openId=${form._id}&tab=submissions`,
    });
  } catch (err) {
    console.error('[appointmentReminders] team notify failed', err);
  }
}

export async function runAppointmentReminders(now = new Date()): Promise<{ scanned: number; queued: number }> {
  if (running) return { scanned: 0, queued: 0 };
  running = true;
  let scanned = 0;
  let queued = 0;
  try {
    const subs = await AppointmentSubmission.find({
      cancelled: { $ne: true },
      isDeleted: { $ne: true },
      'bookedSlot.startAt': { $gt: now, $lte: new Date(now.getTime() + LOOKAHEAD_MS) },
    }).limit(MAX_PER_RUN).lean();
    if (!subs.length) return { scanned: 0, queued: 0 };

    const formIds = [...new Set(subs.map((s) => String(s.appointmentFormId)))];
    const forms = await AppointmentForm.find({ _id: { $in: formIds }, isDeleted: { $ne: true } }).lean();
    const formById = new Map(forms.map((f: any) => [String(f._id), f]));

    // Converted bookings: the lead's assignee is the person handling this visitor.
    const leadIds = subs.map((s: any) => s.leadId).filter(Boolean);
    const leads = leadIds.length ? await Lead.find({ _id: { $in: leadIds } }).select('assignedToId').lean() : [];
    const assigneeByLead = new Map(leads.map((l: any) => [String(l._id), l.assignedToId ? String(l.assignedToId) : null]));

    for (const s of subs as any[]) {
      const form: any = formById.get(String(s.appointmentFormId));
      if (!form || await isSwitchedOff(form.workspaceId, 'crm.forms.appointments')) continue;
      scanned++;
      const tz = form.availability?.timezone;
      const bookedAt = new Date(s.bookedAt || s.submittedAt || s.createdAt);
      for (const kind of dueReminders(s.bookedSlot.startAt, tz, bookedAt, now)) {
        const result = await queueAppointmentReminder({
          kind,
          workspaceId: s.workspaceId,
          submissionId: s._id,
          formId: form._id,
          formName: form.title || form.name,
          fields: form.fields,
          data: s.data || {},
          submittedAt: s.submittedAt,
          bookedSlot: s.bookedSlot,
          timezone: tz,
        });
        if (result === 'queued') queued++;
        await notifyTeam(s, form, kind, tz, assigneeByLead);
      }
    }
    if (queued) console.log(`[appointmentReminders] queued ${queued} reminder(s) from ${scanned} upcoming booking(s)`);
  } catch (err) {
    console.error('[appointmentReminders] run failed', err);
  } finally {
    running = false;
  }
  return { scanned, queued };
}

export function startAppointmentReminderJob(): void {
  cron.schedule('*/5 * * * *', () => { void runAppointmentReminders(); });
  console.log('[appointmentReminders] started (every 5 min)');
}
