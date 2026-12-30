import BlogPost from '../models/BlogPost';
import BlogPostRevision from '../models/BlogPostRevision';

/**
 * Scheduled publishing.
 *
 * A post with status "scheduled" and a `scheduledAt` that has passed is published
 * by claiming it in ONE atomic database operation (find + update together). Two
 * server instances, or two overlapping runs, can therefore never publish the same
 * post twice: whoever's update matches first wins, the other simply finds nothing.
 *
 * Publish date: a post that has never been live gets publishedAt = its scheduledAt,
 * i.e. the time the author chose, not the moment the worker happened to run. So a
 * post due at 09:00 is dated 09:00 even if the server was down until 09:40, and
 * ordering on the blog stays right. A post that WAS live before keeps its
 * original date (same rule as a manual republish).
 */

export const DEFAULT_BATCH_LIMIT = 50;
/** A post still "scheduled" this long after its time is reported as overdue (the worker should have run by then). */
export const OVERDUE_GRACE_MS = 2 * 60 * 1000;

export interface PublishDueResult {
  published: number;
  failed: number;
  slugs: string[];
}

export interface ClaimedPost {
  _id: any;
  title?: string;
  slug: string;
  scheduledAt?: Date;
  publishedAt?: Date;
  updatedBy?: any;
  createdBy?: any;
}

/** Atomically turn the earliest due scheduled post into a published one and return what it looked like BEFORE. */
export async function claimNextDuePost(now: Date): Promise<ClaimedPost | null> {
  return BlogPost.findOneAndUpdate(
    { status: 'scheduled', scheduledAt: { $lte: now } },
    [
      {
        $set: {
          status: 'published',
          publishedAt: { $ifNull: ['$publishedAt', '$scheduledAt'] },
          scheduledAt: '$$REMOVE',
          updatedAt: now,
        },
      },
    ],
    {
      sort: { scheduledAt: 1 },        // oldest due first
      returnDocument: 'before',
      updatePipeline: true,            // Mongoose 9 requires this opt-in for pipeline-style updates
    },
  )
    .select('title slug scheduledAt publishedAt updatedBy createdBy')
    .lean() as unknown as ClaimedPost | null;
}

/** Audit trail entry so History shows "Status: scheduled → published, by the scheduler". Never throws. */
async function recordAutoPublish(post: ClaimedPost): Promise<void> {
  try {
    const changedBy = post.updatedBy ?? post.createdBy; // the admin who scheduled it
    if (!changedBy) return;
    await BlogPostRevision.create({
      post: post._id,
      changedBy,
      action: 'status_changed',
      changes: [
        { field: 'status', from: 'scheduled', to: 'published' },
        { field: 'scheduledAt', from: post.scheduledAt ? new Date(post.scheduledAt).toISOString() : null, to: null },
        { field: 'publishedBy', from: null, to: 'scheduler' },
      ],
    });
  } catch (err) {
    // The post IS published at this point; a missing history line must not turn that into a failure.
    console.error('[blogScheduler] published but could not write the history entry', err);
  }
}

/**
 * Publish everything that is due. Safe to call from several processes at once, and safe to call often.
 * `limit` bounds one run so a large backlog (e.g. after downtime) can't hog the process; the rest is
 * picked up on the next run.
 */
export async function publishDuePosts(opts: { now?: Date; limit?: number } = {}): Promise<PublishDueResult> {
  const now = opts.now ?? new Date();
  const limit = Math.max(1, opts.limit ?? DEFAULT_BATCH_LIMIT);
  const result: PublishDueResult = { published: 0, failed: 0, slugs: [] };

  for (let i = 0; i < limit; i += 1) {
    let post: ClaimedPost | null;
    try {
      post = await claimNextDuePost(now);
    } catch (err) {
      console.error('[blogScheduler] could not check for due posts', err);
      result.failed += 1;
      break; // database trouble: stop this run, try again next time
    }
    if (!post) break;
    result.published += 1;
    result.slugs.push(post.slug);
    await recordAutoPublish(post);
  }
  return result;
}

export interface ScheduleSummary {
  /** Posts whose time passed more than OVERDUE_GRACE_MS ago and are still not live: the worker is not running (or is failing). */
  overdue: number;
  /** When the next scheduled post goes live, or null. */
  nextAt: Date | null;
}

/** Cheap, database-derived health view for the admin posts list (works the same no matter how many instances run). */
export async function getScheduleSummary(now: Date = new Date()): Promise<ScheduleSummary> {
  const overdueBefore = new Date(now.getTime() - OVERDUE_GRACE_MS);
  const [overdue, next] = await Promise.all([
    BlogPost.countDocuments({ status: 'scheduled', scheduledAt: { $lte: overdueBefore } }),
    BlogPost.findOne({ status: 'scheduled', scheduledAt: { $gt: now } }).sort({ scheduledAt: 1 }).select('scheduledAt').lean(),
  ]);
  return { overdue, nextAt: (next as any)?.scheduledAt ?? null };
}
