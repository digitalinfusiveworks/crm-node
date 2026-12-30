import mongoose from 'mongoose';
import SeoNotification, { SeoNotificationType } from '../../models/SeoNotification';
import SuperAdmin from '../../models/SuperAdmin';
import AdminStaff from '../../models/AdminStaff';

export interface NotifyInput {
  type: SeoNotificationType;
  title: string;
  body?: string;
  issueId?: mongoose.Types.ObjectId | string;
  publicPageId?: mongoose.Types.ObjectId | string;
  jobId?: mongoose.Types.ObjectId | string;
}

const DEDUPE_MS = 10 * 60 * 1000;

/**
 * Tell one person something happened. The same kind of message about the same issue is not repeated within
 * ten minutes while the first is still unread, so a flurry of edits does not become a flurry of alerts.
 * Never throws: a notification problem must not undo the action that caused it.
 */
export async function notify(recipientId: string | mongoose.Types.ObjectId | undefined | null, input: NotifyInput): Promise<void> {
  try {
    if (!recipientId || !mongoose.Types.ObjectId.isValid(String(recipientId))) return;
    const dupFilter: any = { recipientId, type: input.type, readAt: { $exists: false }, createdAt: { $gte: new Date(Date.now() - DEDUPE_MS) } };
    if (input.issueId) dupFilter.issueId = input.issueId;
    else if (input.jobId) dupFilter.jobId = input.jobId;
    if (await SeoNotification.exists(dupFilter)) return;
    await SeoNotification.create({ recipientId, ...input });
  } catch (err) {
    console.error('[seo/notify] failed', err);
  }
}

export async function notifyMany(ids: Array<string | mongoose.Types.ObjectId | undefined | null>, input: NotifyInput): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  await Promise.all(unique.map((id) => notify(id, input)));
}

/** Everyone who can review fixes: active super admins plus staff with SEO audit "update". Capped so one event never fans out to hundreds. */
export async function reviewerIds(): Promise<string[]> {
  try {
    const [supers, staff] = await Promise.all([
      SuperAdmin.find({ isActive: { $ne: false } }).select('_id').limit(20).lean(),
      AdminStaff.find({ isActive: true, 'permissions.seoAudit.update': true }).select('_id').limit(30).lean(),
    ]);
    return [...supers, ...staff].map((p: any) => String(p._id));
  } catch (err) {
    console.error('[seo/notify] could not load reviewers', err);
    return [];
  }
}
