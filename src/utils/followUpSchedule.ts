/** Who started the current follow-up, read from the activity log (for records without the stored name). */
export function creatorFromActivity(activity: any[] = []): string | null {
  let creator: string | null = null;
  for (const a of activity) {
    const text = String(a?.text || '');
    if (text.startsWith('Follow-up date cleared')) creator = null;
    else if (text.startsWith('Follow-up scheduled')) creator = creator || a.actor || null;
  }
  return creator;
}

/**
 * Sets, moves or clears a lead/deal follow-up on the document (the caller saves it).
 * Shared by the follow-up endpoint and the create/edit forms so both keep the same
 * "created by" history, reminder gate and activity line.
 */
export function applyFollowUp(
  record: any,
  parsedDate: Date | null,
  actor: { id: any; type?: string; name: string },
): void {
  // "Created by" stays with whoever first scheduled it; a later change is recorded as "updated by".
  if (!parsedDate) {
    record.followUpCreatedById = null;
    record.followUpCreatedByModel = null;
    record.followUpCreatedByName = null;
    record.followUpUpdatedByName = null;
  } else if (!record.followUpDate) {
    record.followUpCreatedById = actor.id;
    record.followUpCreatedByModel = actor.type === 'member' ? 'TeamMember' : 'User';
    record.followUpCreatedByName = actor.name;
    record.followUpUpdatedByName = null;
  } else {
    // Follow-ups saved before this field existed: recover the creator from the activity log.
    record.followUpCreatedByName = record.followUpCreatedByName || creatorFromActivity(record.activity);
    record.followUpUpdatedByName = actor.name;
  }

  record.followUpDate = parsedDate;
  // Rescheduling (or clearing) always re-opens the reminder gate — a
  // brand-new date deserves its own Today/Overdue reminder cycle.
  record.followUpReminderSentAt = null;

  record.activity = record.activity || [];
  record.activity.push({
    at: new Date(),
    text: parsedDate
      ? `Follow-up scheduled for ${parsedDate.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })} by ${actor.name}`
      : `Follow-up date cleared by ${actor.name}`,
    actor: actor.name,
    type: 'updated',
  });
}
