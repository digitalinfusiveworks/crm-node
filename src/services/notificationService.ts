import Notification, { NotificationRecipientType } from '../models/Notification';
import Watch, { WatchModule } from '../models/Watch';
import Role from '../models/Role';
import TeamMember from '../models/TeamMember';
import { pingRecipients } from '../realtime/socket';
import { queueEmailsForNotification } from './emailNotificationService';
import { PUSH_EMAIL_TYPE_BY_CATEGORY } from '../config/emailNotifications';

// ─── Push notifications (SuperAdmin → workspace) ───────────────────────────────
// Bulk targeting is deliberately never a fan-out write: 'workspace-all' and
// 'selected-workspaces' and 'broadcast-all' each create exactly ONE Notification
// document. NotificationRead (written lazily, per user, only on open) is what
// tracks who has seen it — see models/NotificationRead.ts.

export type PushRecipientType = 'workspace-all' | 'selected-workspaces' | 'broadcast-all';

export interface CreatePushParams {
  senderId: string;
  recipientType: PushRecipientType;
  workspaceId?: string;          // required for 'workspace-all'
  targetWorkspaceIds?: string[]; // required for 'selected-workspaces'
  title: string;
  message: string;
  link?: string;
  // Optional: also email each target workspace's OWNER, as a platform email in
  // this category ('serviceStatus' is locked on; 'productUpdates' respects the
  // owner's toggle). Omitted = in-app only (the original behaviour).
  emailCategory?: 'serviceStatus' | 'productUpdates';
}

export async function createPushNotification(params: CreatePushParams) {
  const { senderId, recipientType, workspaceId, targetWorkspaceIds, title, message, link, emailCategory } = params;

  if (recipientType === 'workspace-all' && !workspaceId) {
    throw new Error('workspaceId is required for recipientType "workspace-all"');
  }
  if (recipientType === 'selected-workspaces' && (!targetWorkspaceIds || targetWorkspaceIds.length === 0)) {
    throw new Error('targetWorkspaceIds is required for recipientType "selected-workspaces"');
  }

  const notification = await Notification.create({
    workspaceId: recipientType === 'workspace-all' ? workspaceId : undefined,
    recipientType,
    targetWorkspaceIds: recipientType === 'selected-workspaces' ? targetWorkspaceIds : undefined,
    source: 'push',
    senderType: 'superadmin',
    senderId,
    title,
    message,
    link,
  });

  pingRecipients({
    recipientType,
    workspaceId: notification.workspaceId ?? undefined,
    targetWorkspaceIds: notification.targetWorkspaceIds,
  });

  if (emailCategory && PUSH_EMAIL_TYPE_BY_CATEGORY[emailCategory]) {
    void queueEmailsForNotification(notification, { emailTypeKey: PUSH_EMAIL_TYPE_BY_CATEGORY[emailCategory] });
  }

  return notification;
}

// ─── Activity notifications (system → workspace users) ────────────────────────
// Recipients = the rule-based "base" recipient(s) for the event (assignee, reviewer,
// requestedBy, etc. — resolved by the calling controller, since only it knows which
// field applies) UNION anyone watching that record, MINUS whoever performed the action.

export interface CreateActivityParams {
  emailCopy?: boolean;
  workspaceId: string;
  actorId?: string | null;         // never notify the actor about their own action
  baseRecipientIds: Array<string | null | undefined>;
  module?: WatchModule;            // when set with entityId, watchers are merged in
  entityId?: string;
  event: string;
  title: string;
  message: string;
  link?: string;
}

export async function createActivityNotification(params: CreateActivityParams) {
  const { workspaceId, actorId, baseRecipientIds, module, entityId, event, title, message, link } = params;

  const recipients = new Set<string>(
    baseRecipientIds.filter((id): id is string => !!id).map(String)
  );

  if (module && entityId) {
    const watchers = await Watch.find({ module, entityId }).distinct('userId');
    for (const w of watchers) recipients.add(String(w));
  }

  if (actorId) recipients.delete(String(actorId));

  if (recipients.size === 0) return null;

  const recipientIds = Array.from(recipients);
  const recipientType: NotificationRecipientType = recipientIds.length === 1 ? 'user' : 'explicit-list';

  const notification = await Notification.create({
    workspaceId,
    recipientType,
    recipientIds,
    source: 'activity',
    senderType: 'system',
    title,
    message,
    link,
    meta: { module, entityId, event },
  });

  pingRecipients({ recipientType, recipientIds });

  // Email copy — same recipients, gated by the owner's settings + credits.
  // Fire-and-forget: never throws, never slows the triggering request.
  if (params.emailCopy !== false) void queueEmailsForNotification(notification);

  return notification;
}

// Policy is the one activity type that's inherently workspace-wide (everyone must
// acknowledge it), so it reuses push's workspace-all targeting instead of resolving
// individual recipients — still source: 'activity' / senderType: 'system' though.
export interface CreateWorkspaceActivityParams {
  emailCopy?: boolean;
  workspaceId: string;
  event?: string;
  module?: string;   // e.g. 'accountManager' — omit for the plain policy-style case
  entityId?: string;
  title: string;
  message: string;
  link?: string;
}

export async function createWorkspaceActivityNotification(params: CreateWorkspaceActivityParams) {
  const { workspaceId, event, module, entityId, title, message, link } = params;

  const notification = await Notification.create({
    workspaceId,
    recipientType: 'workspace-all',
    source: 'activity',
    senderType: 'system',
    title,
    message,
    link,
    meta: { event, module, entityId },
  });

  pingRecipients({ recipientType: 'workspace-all', workspaceId });

  if (params.emailCopy !== false) void queueEmailsForNotification(notification);

  return notification;
}

// Account Manager introduction is workspace-wide (owner + every team member
// should see "meet your account manager"), so it rides the same workspace-all
// targeting as the policy broadcast above — this is just a thin, purpose-named
// wrapper so callers (controllers/accountManager.ts) don't have to know that.
export interface CreateAccountManagerIntroParams {
  emailCopy?: boolean;
  workspaceId: string;
  title: string;
  message: string;
  meta: { module: string; entityId: string; event: string };
  link?: string;
}

export async function createActivityNotificationForUsers(params: CreateAccountManagerIntroParams) {
  const { workspaceId, title, message, meta, link } = params;
  return createWorkspaceActivityNotification({
    workspaceId,
    title,
    message,
    link,
    module: meta.module,
    entityId: meta.entityId,
    event: meta.event,
    emailCopy: params.emailCopy,
  });
}

// ─── Watch (follow a specific record) ──────────────────────────────────────────

export async function watchRecord(params: {
  workspaceId: string;
  userId: string;
  module: WatchModule;
  entityId: string;
}) {
  const { workspaceId, userId, module, entityId } = params;
  return Watch.findOneAndUpdate(
    { module, entityId, userId },
    { $setOnInsert: { workspaceId, userId, module, entityId } },
    { upsert: true, returnDocument: 'after' }
  );
}

export async function unwatchRecord(params: { userId: string; module: WatchModule; entityId: string }) {
  const { userId, module, entityId } = params;
  await Watch.deleteOne({ module, entityId, userId });
}

export async function isWatching(params: { userId: string; module: WatchModule; entityId: string }): Promise<boolean> {
  const { userId, module, entityId } = params;
  const exists = await Watch.exists({ module, entityId, userId });
  return !!exists;
}

export async function getWorkspaceAdminIds(workspaceId: string): Promise<string[]> {
  const adminRoleIds = await Role.find({ workspaceId, accessLevel: 'Admin', isDeleted: false })
    .distinct('_id');
  if (adminRoleIds.length === 0) return [];

  const adminMemberIds = await TeamMember.find({ role: { $in: adminRoleIds } }).distinct('_id');
  return adminMemberIds.map(String);
}