// Turns in-app notifications (and form / appointment submissions) into queued
// emails. Nothing here sends email — rows are written to EmailOutbox and
// jobs/emailOutboxWorker.ts delivers them.
//
// Rules (agreed 2026-09-26):
//   - WHO gets an email is never configurable: it's exactly the recipients the
//     in-app notification already resolved (assignee / reviewer / requester /
//     watchers, minus the actor). Platform rows go to the workspace owner only.
//   - WHETHER an email is sent is controlled by the workspace owner, per
//     category (one row per module), on the Notification settings page. An
//     owner switching a row off stops that email for everyone in the workspace.
//     Locked rows (subscriptions, security, service status) can't be switched off.
//   - Module emails cost 1 workspace email credit per recipient; platform
//     emails are free. No credits → email is blocked (logged as cancelled).
//   - Website forms and appointment forms can additionally email the person
//     who submitted — only when the submission contains an email address.
import mongoose from 'mongoose';
import User from '../models/User';
import AccountManager from '../models/AccountManager';
import TeamMember from '../models/TeamMember';
import EmailOutbox from '../models/EmailOutbox';
import { INotification } from '../models/Notification';
import {
  CATEGORY_BY_KEY, EMAIL_CATEGORIES, EMAIL_TYPE_BY_KEY, EmailCategory, EmailType, resolveEmailType,
} from '../config/emailNotifications';
import { getEffectiveTemplate, renderTemplate, appUrl, defaultBrandName } from './emailTemplateRenderer';
import { reserveCredits, releaseCredit } from './emailCreditService';

type Id = string | mongoose.Types.ObjectId;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ─── Settings ───────────────────────────────────────────────────────────────

export interface CategorySettingView {
  key: string;
  label: string;
  description: string;
  locked: boolean;
  chargeable: boolean;
  channels: { email: { enabled: boolean; locked: boolean } };
}

/** Effective on/off for every category (locked → always true). */
export function effectiveCategorySettings(
  stored: Map<string, { email?: boolean }> | Record<string, { email?: boolean }> | null | undefined,
): Record<string, boolean> {
  const get = (k: string) =>
    stored instanceof Map ? stored.get(k) : (stored as Record<string, { email?: boolean }> | undefined)?.[k];
  const out: Record<string, boolean> = {};
  for (const c of EMAIL_CATEGORIES) {
    if (c.locked) { out[c.key] = true; continue; }
    const v = get(c.key)?.email;
    out[c.key] = typeof v === 'boolean' ? v : c.defaultEnabled;
  }
  return out;
}

export function buildSettingsView(stored: Parameters<typeof effectiveCategorySettings>[0]) {
  const eff = effectiveCategorySettings(stored);
  const toView = (c: EmailCategory): CategorySettingView => ({
    key: c.key,
    label: c.label,
    description: c.description,
    locked: c.locked,
    chargeable: c.chargeable,
    channels: { email: { enabled: eff[c.key], locked: c.locked } },
  });
  return {
    channels: [{ key: 'email', label: 'Email' }],
    groups: [
      { key: 'platform', label: 'Account & platform', categories: EMAIL_CATEGORIES.filter((c) => c.group === 'platform').map(toView) },
      { key: 'module',   label: 'Modules',            categories: EMAIL_CATEGORIES.filter((c) => c.group === 'module').map(toView) },
    ],
  };
}

// ─── Recipients ─────────────────────────────────────────────────────────────

interface Recipient {
  id: mongoose.Types.ObjectId | null;
  model: 'User' | 'TeamMember' | 'External';
  email: string;
  name: string;
}

interface WorkspaceOwner {
  _id: mongoose.Types.ObjectId;
  name: string;
  email: string;
  company?: { name?: string };
  emailNotificationSettings?: Map<string, { email?: boolean }> | Record<string, { email?: boolean }>;
  isVerified?: boolean;
}

function workspaceName(owner: WorkspaceOwner): string {
  return owner.company?.name?.trim() || owner.name || 'your workspace';
}

async function loadOwner(workspaceId: Id): Promise<WorkspaceOwner | null> {
  return (await User.findById(workspaceId)
    .select('name email company emailNotificationSettings isVerified')
    .lean()) as unknown as WorkspaceOwner | null;
}

function ownerRecipient(owner: WorkspaceOwner): Recipient {
  return { id: owner._id, model: 'User', email: owner.email, name: owner.name };
}

/** Owner + ACTIVE team members only (pending / suspended / archived / deleted never get email). */
async function resolveRecipients(owner: WorkspaceOwner, ids: 'all' | string[]): Promise<Recipient[]> {
  const out: Recipient[] = [];
  const ownerId = String(owner._id);
  const wantOwner = ids === 'all' || ids.includes(ownerId);
  if (wantOwner) out.push(ownerRecipient(owner));

  const memberFilter: any = { invitedBy: owner._id, status: 'active', isDeleted: { $ne: true } };
  if (ids !== 'all') {
    const memberIds = ids.filter((id) => id !== ownerId && mongoose.isValidObjectId(id));
    if (!memberIds.length) return out;
    memberFilter._id = { $in: memberIds };
  }
  const members = await TeamMember.find(memberFilter).select('name email').lean();
  for (const m of members) {
    out.push({ id: m._id as mongoose.Types.ObjectId, model: 'TeamMember', email: m.email, name: m.name });
  }
  return out;
}

// ─── Enqueue one row (credits + idempotency) ────────────────────────────────

interface EnqueueParams {
  workspaceId: mongoose.Types.ObjectId | null;
  category: EmailCategory;
  type: EmailType;
  dedupeKey: string;
  recipient: Recipient;
  rendered: { subject: string; html: string; text: string };
  fromName?: string | null;
  replyTo?: string | null;
  unsubscribeUrl?: string | null;
  notificationId?: mongoose.Types.ObjectId | null;
  module?: string | null;
  entityId?: string | null;
  event?: string | null;
}

async function enqueueOne(p: EnqueueParams): Promise<'queued' | 'blocked' | 'duplicate' | 'skipped'> {
  if (!p.recipient.email || !EMAIL_RE.test(p.recipient.email)) return 'skipped';
  if (await EmailOutbox.exists({ dedupeKey: p.dedupeKey })) return 'duplicate';

  const chargeable = p.category.chargeable && !!p.workspaceId;
  let creditStatus: 'free' | 'reserved' | 'blocked' = 'free';
  if (chargeable) {
    creditStatus = (await reserveCredits(p.workspaceId!, 1)) ? 'reserved' : 'blocked';
  }

  try {
    await EmailOutbox.create({
      workspaceId: p.workspaceId,
      category: p.category.key,
      emailType: p.type.key,
      dedupeKey: p.dedupeKey,
      notificationId: p.notificationId ?? null,
      module: p.module ?? null,
      entityId: p.entityId ?? null,
      event: p.event ?? null,
      recipientId: p.recipient.id,
      recipientModel: p.recipient.model,
      toEmail: p.recipient.email,
      toName: p.recipient.name || null,
      fromName: p.fromName ?? null,
      replyTo: p.replyTo ?? null,
      unsubscribeUrl: p.unsubscribeUrl ?? null,
      subject: p.rendered.subject,
      html: p.rendered.html,
      text: p.rendered.text,
      status: creditStatus === 'blocked' ? 'cancelled' : 'queued',
      cancelReason: creditStatus === 'blocked' ? 'insufficient_credits' : null,
      creditStatus,
      nextAttemptAt: new Date(),
    });
  } catch (err: any) {
    if (creditStatus === 'reserved') await releaseCredit(p.workspaceId!);
    if (err?.code === 11000) return 'duplicate';
    throw err;
  }
  return creditStatus === 'blocked' ? 'blocked' : 'queued';
}

// ─── Account manager introductions ───────────────────────────────────────────

const ACCOUNT_MANAGER_EMAIL_TYPE = 'platform.accountManagerAssigned';

async function enqueueAccountManagerIntroduction(
  owner: WorkspaceOwner, manager: { name: string; email?: string | null }, managerId: string,
  notificationId?: mongoose.Types.ObjectId,
) {
  const type = EMAIL_TYPE_BY_KEY[ACCOUNT_MANAGER_EMAIL_TYPE];
  const category = CATEGORY_BY_KEY[type.category];
  const rendered = renderTemplate(type.defaults, { 'manager.name': manager.name }, {
    buttonUrl: 'https://cubigent.com/demo',
    ctaStyle: 'button',
    signOff: 'Best regards,\nThe Cubigent Team',
  });
  await enqueueOne({
    workspaceId: owner._id,
    category, type, recipient: ownerRecipient(owner), rendered,
    dedupeKey: notificationId ? `n:${notificationId}:${owner._id}` : `signup:account-manager:${owner._id}`,
    notificationId,
    replyTo: manager.email && EMAIL_RE.test(manager.email) ? manager.email : null,
    module: 'accountManager',
    entityId: managerId,
    event: 'assigned',
  });
}

/** Called by signup verification only after the mail provider accepts the welcome email. */
export async function queueSignupAccountManagerIntroduction(workspaceId: Id, managerId: Id): Promise<void> {
  const [owner, manager] = await Promise.all([
    loadOwner(workspaceId),
    AccountManager.findById(managerId).select('name email').lean(),
  ]);
  if (owner?.isVerified && manager) {
    await enqueueAccountManagerIntroduction(owner, manager, String(managerId));
  }
}

// ─── Notification → email ───────────────────────────────────────────────────

export interface QueueForNotificationOptions {
  /** Force a specific email type (SuperAdmin push notifications pick serviceStatus / productUpdates). */
  emailTypeKey?: string;
}

async function queueForWorkspace(
  notification: INotification, workspaceId: Id, type: EmailType, category: EmailCategory,
): Promise<void> {
  const owner = await loadOwner(workspaceId);
  if (!owner) return;

  const enabled = effectiveCategorySettings(owner.emailNotificationSettings)[category.key];
  if (!enabled) return;

  if (type.key === ACCOUNT_MANAGER_EMAIL_TYPE) {
    const managerId = notification.meta?.entityId;
    if (!owner.isVerified || !managerId || !mongoose.isValidObjectId(managerId)) return;
    const manager = await AccountManager.findById(managerId).select('name email').lean();
    if (manager) {
      await enqueueAccountManagerIntroduction(owner, manager, String(managerId), notification._id as mongoose.Types.ObjectId);
    }
    return;
  }

  let recipients: Recipient[];
  if (category.ownerOnly) {
    recipients = [ownerRecipient(owner)];
  } else if (notification.recipientType === 'user' || notification.recipientType === 'explicit-list') {
    recipients = await resolveRecipients(owner, (notification.recipientIds ?? []).map(String));
  } else {
    recipients = await resolveRecipients(owner, 'all');
  }
  if (!recipients.length) return;

  const template = await getEffectiveTemplate(owner._id, type.key);
  const wsName = workspaceName(owner);
  const buttonUrl = appUrl(notification.link);

  for (const r of recipients) {
    const rendered = renderTemplate(
      template,
      { 'recipient.name': r.name || 'there', 'workspace.name': wsName, title: notification.title, message: notification.message },
      {
        buttonUrl,
        footer: category.group === 'platform'
          ? `You're receiving this email because you own the ${wsName} workspace on ${defaultBrandName()}.`
          : `You're receiving this email because you're part of ${wsName} on ${defaultBrandName()}. Your workspace owner manages these emails in Notification settings.`,
      },
    );
    await enqueueOne({
      workspaceId: owner._id,
      category, type,
      dedupeKey: `n:${notification._id}:${r.id}`,
      recipient: r,
      rendered,
      notificationId: notification._id as mongoose.Types.ObjectId,
      module: notification.meta?.module ?? null,
      entityId: notification.meta?.entityId ?? null,
      event: notification.meta?.event ?? null,
    });
  }
}

/**
 * Called right after a Notification is created (see services/notificationService.ts).
 * Never throws — email is best-effort and must not break the action that
 * triggered the notification.
 */
export async function queueEmailsForNotification(
  notification: INotification, opts: QueueForNotificationOptions = {},
): Promise<void> {
  try {
    const type = opts.emailTypeKey
      ? EMAIL_TYPE_BY_KEY[opts.emailTypeKey]
      : resolveEmailType(notification.meta?.module, notification.meta?.event);
    if (!type) return; // not in the catalog → in-app only
    const category = CATEGORY_BY_KEY[type.category];

    let workspaceIds: Id[];
    switch (notification.recipientType) {
      case 'selected-workspaces':
        workspaceIds = notification.targetWorkspaceIds ?? [];
        break;
      case 'broadcast-all':
        workspaceIds = await User.find({ isVerified: true }).distinct('_id');
        break;
      default:
        workspaceIds = notification.workspaceId ? [notification.workspaceId] : [];
    }

    for (const wsId of workspaceIds) {
      try {
        await queueForWorkspace(notification, wsId, type, category);
      } catch (err) {
        console.error(`[emailNotifications] failed to queue for workspace ${wsId}`, err);
      }
    }
  } catch (err) {
    console.error('[emailNotifications] queueEmailsForNotification failed', err);
  }
}

// ─── Submission → confirmation email to the submitter ───────────────────────

interface SubmissionField {
  id: string;
  type: string;
  label: string;
  order?: number;
}

export interface SubmitterConfirmationParams {
  kind: 'form' | 'appointment' | 'popup';
  workspaceId: Id;
  submissionId: Id;
  formId: Id;
  formName: string;
  fields: SubmissionField[];
  data: Record<string, any>;
  submittedAt?: Date;
  bookedSlot?: { startAt: Date; endAt: Date };
  timezone?: string;
  /** Popup Forms map fields to email/name explicitly, so they pass them in. */
  toEmail?: string;
  submitterName?: string;
  /** Per-popup auto-response copy; replaces the workspace template's subject/body. */
  templateOverride?: { subject: string; body: string };
}

function valueToString(v: any): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(valueToString).filter(Boolean).join(', ');
  if (typeof v === 'object') return '';
  return String(v).trim();
}

/** The submitter's email: the first `email`-type field, else any field labelled "email". */
export function findSubmitterEmail(fields: SubmissionField[], data: Record<string, any>): string | null {
  const ordered = [...fields].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const candidates = [
    ...ordered.filter((f) => f.type === 'email'),
    ...ordered.filter((f) => f.type !== 'email' && /e-?mail/i.test(f.label)),
  ];
  for (const f of candidates) {
    const v = valueToString(data[f.id]).toLowerCase();
    if (EMAIL_RE.test(v)) return v;
  }
  return null;
}

export function findSubmitterName(fields: SubmissionField[], data: Record<string, any>): string | null {
  const textish = fields.filter((f) => f.type === 'text');
  const byLabel = (re: RegExp) => textish.find((f) => re.test(f.label) && valueToString(data[f.id]));
  const first = byLabel(/first\s*name/i);
  const last = byLabel(/last\s*name|surname/i);
  if (first) return [valueToString(data[first.id]), last ? valueToString(data[last.id]) : ''].filter(Boolean).join(' ');
  const full = byLabel(/\bname\b/i);
  if (full && !/company|business|organi[sz]ation/i.test(full.label)) return valueToString(data[full.id]);
  return null;
}

export function buildSubmissionSummary(fields: SubmissionField[], data: Record<string, any>): string {
  return [...fields]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .filter((f) => f.type !== 'file')
    .map((f) => [f.label, valueToString(data[f.id])] as const)
    .filter(([, v]) => v)
    .map(([label, v]) => `${label}: ${v}`)
    .join('\n');
}

function fmt(date: Date, timeZone: string, opts: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat('en-IN', { timeZone, ...opts }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', ...opts }).format(date);
  }
}

/** Template variables shared by every email sent to the person who submitted a form / booked a slot. */
function buildSubmitterVars(
  p: Pick<SubmitterConfirmationParams, 'formName' | 'fields' | 'data' | 'bookedSlot'>,
  ctx: { toEmail: string; name: string | null | undefined; tz: string; submittedAt: Date; wsName: string },
): Record<string, string> {
  const { toEmail, name, tz, submittedAt, wsName } = ctx;
  const vars: Record<string, string> = {
    'submitter.name': name || 'there',
    'submitter.email': toEmail,
    'form.name': p.formName,
    'workspace.name': wsName,
    'submission.summary': buildSubmissionSummary(p.fields, p.data),
    'submission.date': fmt(submittedAt, tz, { dateStyle: 'medium', timeStyle: 'short' }),
  };
  if (p.bookedSlot) {
    vars['appointment.date'] = fmt(new Date(p.bookedSlot.startAt), tz, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    vars['appointment.time'] =
      `${fmt(new Date(p.bookedSlot.startAt), tz, { hour: 'numeric', minute: '2-digit' })} – ${fmt(new Date(p.bookedSlot.endAt), tz, { hour: 'numeric', minute: '2-digit' })}`;
    vars['appointment.timezone'] = tz;
  }
  return vars;
}

export async function queueSubmitterConfirmation(p: SubmitterConfirmationParams): Promise<void> {
  try {
    const typeKey = p.kind === 'form' ? 'form.submitterConfirmation'
      : p.kind === 'popup' ? 'popupForm.submitterConfirmation'
      : 'appointment.submitterConfirmation';
    const type = EMAIL_TYPE_BY_KEY[typeKey];
    const category = CATEGORY_BY_KEY[type.category];

    const toEmail = (p.toEmail && EMAIL_RE.test(p.toEmail) ? p.toEmail.toLowerCase() : null) || findSubmitterEmail(p.fields, p.data);
    if (!toEmail) return; // no email address in the submission → nothing to send

    const owner = await loadOwner(p.workspaceId);
    if (!owner) return;
    if (!effectiveCategorySettings(owner.emailNotificationSettings)[category.key]) return;

    const tz = p.timezone || 'Asia/Kolkata';
    const submittedAt = p.submittedAt ?? new Date();
    const wsName = workspaceName(owner);
    const name = p.submitterName || findSubmitterName(p.fields, p.data);

    const vars = buildSubmitterVars(p, { toEmail, name, tz, submittedAt, wsName });

    const baseTemplate = await getEffectiveTemplate(owner._id, type.key);
    const template = p.templateOverride
      ? { ...baseTemplate, subject: p.templateOverride.subject || baseTemplate.subject, body: p.templateOverride.body || baseTemplate.body }
      : baseTemplate;
    const rendered = renderTemplate(template, vars, {
      brandName: wsName,
      footer: `You're receiving this email because you submitted "${p.formName}" to ${wsName}.`,
    });

    await enqueueOne({
      workspaceId: owner._id,
      category, type,
      dedupeKey: `sub:${p.kind}:${p.submissionId}`,
      recipient: { id: null, model: 'External', email: toEmail, name: name || '' },
      rendered,
      fromName: wsName,
      replyTo: owner.email,
      module: p.kind === 'form' ? 'form' : p.kind === 'popup' ? 'popupForm' : 'appointmentForm',
      entityId: String(p.formId),
      event: 'submitter-confirmation',
    });
  } catch (err) {
    console.error('[emailNotifications] queueSubmitterConfirmation failed', err);
  }
}


// ─── Appointment reminders (to the person who booked) ───────────────────────

export type AppointmentReminderKind = 'morning' | 'oneHour';

export interface AppointmentReminderParams {
  kind: AppointmentReminderKind;
  workspaceId: Id;
  submissionId: Id;
  formId: Id;
  formName: string;
  fields: SubmissionField[];
  data: Record<string, any>;
  submittedAt?: Date;
  bookedSlot: { startAt: Date; endAt: Date };
  timezone?: string;
}

/**
 * Queues one reminder email for a booking. Safe to call every scheduler tick:
 * the dedupe key is (submission + slot start time + kind), so
 *   - the same reminder is never queued twice, and
 *   - a rescheduled booking (new start time) gets a fresh set of reminders.
 * Returns the outcome so the job can log it; never throws.
 */
export async function queueAppointmentReminder(p: AppointmentReminderParams): Promise<'queued' | 'blocked' | 'duplicate' | 'skipped'> {
  try {
    const typeKey = p.kind === 'morning' ? 'appointment.reminderMorning' : 'appointment.reminderOneHour';
    const type = EMAIL_TYPE_BY_KEY[typeKey];
    const category = CATEGORY_BY_KEY[type.category];

    const toEmail = findSubmitterEmail(p.fields, p.data);
    if (!toEmail) return 'skipped'; // no email address in the booking

    const owner = await loadOwner(p.workspaceId);
    if (!owner) return 'skipped';
    if (!effectiveCategorySettings(owner.emailNotificationSettings)[category.key]) return 'skipped';

    const tz = p.timezone || 'Asia/Kolkata';
    const wsName = workspaceName(owner);
    const name = findSubmitterName(p.fields, p.data);
    const vars = buildSubmitterVars(p, { toEmail, name, tz, submittedAt: p.submittedAt ?? new Date(), wsName });

    const template = await getEffectiveTemplate(owner._id, type.key);
    const rendered = renderTemplate(template, vars, {
      brandName: wsName,
      footer: `You're receiving this reminder because you booked an appointment ("${p.formName}") with ${wsName}.`,
    });

    return await enqueueOne({
      workspaceId: owner._id,
      category, type,
      dedupeKey: `appt-reminder:${p.submissionId}:${new Date(p.bookedSlot.startAt).getTime()}:${p.kind}`,
      recipient: { id: null, model: 'External', email: toEmail, name: name || '' },
      rendered,
      fromName: wsName,
      replyTo: owner.email,
      module: 'appointmentForm',
      entityId: String(p.formId),
      event: p.kind === 'morning' ? 'appointment-reminder-morning' : 'appointment-reminder-1h',
    });
  } catch (err) {
    console.error('[emailNotifications] queueAppointmentReminder failed', err);
    return 'skipped';
  }
}


// ─── CRM Automation & Engagement (workflow / campaign emails to a lead) ─────

export interface AutomationEmailParams {
  workspaceId: Id;
  /** Unique per intended send: the same key can never queue twice (retried steps, redelivered events). */
  dedupeKey: string;
  toEmail: string;
  toName?: string | null;
  subject: string;
  html: string;
  text: string;
  /** Lets Gmail, Outlook etc. show their own Unsubscribe button. */
  unsubscribeUrl?: string | null;
  /** e.g. the lead the email is about (shown in the email log). */
  module?: string | null;
  entityId?: string | null;
  event?: string | null;
}
export type AutomationEmailResult =
  | { status: 'queued' | 'duplicate'; outboxId: mongoose.Types.ObjectId | null }
  | { status: 'blocked' | 'skipped' | 'disabled'; reason: string };

/**
 * Queue ONE automation email. Respects the owner's on/off switch for the "CRM Automation & Engagement" category,
 * reserves one email credit (no credits → blocked, nothing sent) and writes the EmailOutbox row that
 * jobs/emailOutboxWorker.ts delivers with retries. Idempotent on `dedupeKey`.
 */
export async function queueAutomationEmail(p: AutomationEmailParams): Promise<AutomationEmailResult> {
  const type = EMAIL_TYPE_BY_KEY['automation.message'];
  const category = CATEGORY_BY_KEY[type.category];
  const owner = await loadOwner(p.workspaceId);
  if (!owner) return { status: 'skipped', reason: 'workspace_not_found' };
  if (!effectiveCategorySettings(owner.emailNotificationSettings)[category.key]) return { status: 'disabled', reason: 'email_category_off' };
  const r = await enqueueOne({
    workspaceId: owner._id, category, type, dedupeKey: p.dedupeKey,
    recipient: { id: null, model: 'External', email: p.toEmail.toLowerCase(), name: p.toName || '' },
    rendered: { subject: p.subject, html: p.html, text: p.text },
    fromName: workspaceName(owner), replyTo: owner.email, unsubscribeUrl: p.unsubscribeUrl ?? null,
    module: p.module ?? null, entityId: p.entityId ?? null, event: p.event ?? 'automation-message',
  });
  if (r === 'queued' || r === 'duplicate') {
    const row = await EmailOutbox.findOne({ dedupeKey: p.dedupeKey }).select('_id').lean();
    return { status: r, outboxId: (row?._id as mongoose.Types.ObjectId) ?? null };
  }
  return r === 'blocked' ? { status: 'blocked', reason: 'insufficient_credits' } : { status: 'skipped', reason: 'invalid_email' };
}

/** Workspace display name + reply-to for the email footer / preview. */
export async function automationSenderInfo(workspaceId: Id): Promise<{ brandName: string; replyTo: string | null } | null> {
  const owner = await loadOwner(workspaceId);
  return owner ? { brandName: workspaceName(owner), replyTo: owner.email } : null;
}
