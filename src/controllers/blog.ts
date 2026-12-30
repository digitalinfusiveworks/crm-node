import { Request, Response } from 'express';
import mongoose from 'mongoose';
import BlogPost, { BlogPostStatus } from '../models/BlogPost';
import BlogPostRevision from '../models/BlogPostRevision';
import { withAdminPerson } from '../services/adminPeople';
import { postScopeFilter, postVisible, linkedBlogAuthor, canPublish, PUBLISH_DENIED_MESSAGE } from '../middleware/adminAccess';
import BlogCategory from '../models/BlogCategory';
import { scanPost } from '../services/internalLinkScanner';
import { resolveAvatarUrl, resolvePublicAvatarUrl } from './blogAuthor';
import {
  isReservedSlug, escapeRegex, cleanQueryString, clampInt, parseScheduledAt, buildRelatedFilter, PUBLIC_CACHE_CONTROL,
} from '../services/blogRules';
import { getScheduleSummary } from '../services/blogScheduler';
import { slugTakenByRedirect, recordSlugChange, clearRedirectsFor, resolveRedirectSlug } from '../services/blogSlug';


async function withResolvedAuthorAvatar<T extends { author?: any }>(post: T | null): Promise<T | null> {
  if (post?.author) {
    (post.author as any).avatarUrl = await resolveAvatarUrl(post.author as any);
  }
  return post;
}
async function withResolvedAuthorAvatars<T extends { author?: any }>(posts: T[]): Promise<T[]> {
  await Promise.all(posts.map((p) => withResolvedAuthorAvatar(p)));
  return posts;
}

// Public responses use a long-lived, reused avatar link so cached JSON never carries a dead image URL.
async function withPublicAuthorAvatar<T extends { author?: any }>(post: T | null): Promise<T | null> {
  if (post?.author) {
    (post.author as any).avatarUrl = await resolvePublicAvatarUrl(post.author as any);
  }
  return post;
}
async function withPublicAuthorAvatars<T extends { author?: any }>(posts: T[]): Promise<T[]> {
  await Promise.all(posts.map((p) => withPublicAuthorAvatar(p)));
  return posts;
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function stripHtml(html: string): string {
  return (html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function computeReadingStats(content: string) {
  const text = stripHtml(content);
  const wordCount = text ? text.split(' ').filter(Boolean).length : 0;
  const readingTime = Math.max(1, Math.round(wordCount / 200));
  return { wordCount, readingTime };
}

async function uniqueSlug(base: string, ignoreId?: string): Promise<string> {
  let slug = slugify(base) || 'post';
  let n = 1;
  // Keep trying suffixes until we find one that isn't taken by another post.
  // A slug is also unavailable if it is the old URL of a different post
  // (it redirects there), so new posts can't hijack those links.
  // Reserved words ("admin", "categories") would be swallowed by fixed API routes, so they are never used as-is.
  while (
    isReservedSlug(slug) ||
    (await BlogPost.exists({ slug, ...(ignoreId ? { _id: { $ne: ignoreId } } : {}) })) ||
    (await slugTakenByRedirect(slug, ignoreId))
  ) {
    n += 1;
    slug = `${slugify(base) || 'post'}-${n}`;
  }
  return slug;
}

// Fields we track for the edit-history log. Content is tracked as a single
// "content" entry (before/after full HTML diffing is overkill for a change
// feed) rather than word-by-word — the revision list shows *that* it changed,
// the word count delta gives a sense of *how much*.
const TRACKED_SCALAR_FIELDS = ['title', 'subtitle', 'excerpt', 'slug', 'status'] as const;

function valuesDiffer(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
}

interface RevisionChange { field: string; from: unknown; to: unknown; }

const isoOrNull = (d: unknown): string | null => (d ? new Date(d as any).toISOString() : null);

function diffPostFields(before: any, after: Record<string, any>): RevisionChange[] {
  const changes: RevisionChange[] = [];

  // When a post is scheduled, moved or unscheduled, History shows the time (not just "status changed").
  if (after.scheduledAt !== undefined && valuesDiffer(isoOrNull(before.scheduledAt), isoOrNull(after.scheduledAt))) {
    changes.push({ field: 'scheduledAt', from: isoOrNull(before.scheduledAt), to: isoOrNull(after.scheduledAt) });
  }

  for (const field of TRACKED_SCALAR_FIELDS) {
    if (after[field] !== undefined && valuesDiffer(before[field], after[field])) {
      changes.push({ field, from: before[field] ?? null, to: after[field] });
    }
  }

  if (after.content !== undefined && valuesDiffer(before.content, after.content)) {
    const beforeWords = computeReadingStats(before.content || '').wordCount;
    const afterWords = computeReadingStats(after.content || '').wordCount;
    changes.push({ field: 'content', from: `${beforeWords} words`, to: `${afterWords} words` });
  }

  if (after.category !== undefined && valuesDiffer(String(before.category || ''), String(after.category || ''))) {
    changes.push({ field: 'category', from: before.category ? String(before.category) : null, to: after.category ? String(after.category) : null });
  }

  if (Array.isArray(after.tags) && valuesDiffer(before.tags || [], after.tags)) {
    changes.push({ field: 'tags', from: before.tags || [], to: after.tags });
  }

  if (after.coverImage !== undefined && valuesDiffer(before.coverImage, after.coverImage)) {
    changes.push({ field: 'coverImage', from: before.coverImage?.url || null, to: after.coverImage?.url || null });
  }

  if (after.author !== undefined && valuesDiffer(String(before.author || ''), String(after.author || ''))) {
    changes.push({ field: 'author', from: before.author ? String(before.author) : null, to: after.author ? String(after.author) : null });
  }

  if (after.seo) {
    for (const key of ['title', 'description', 'focusKeyword'] as const) {
      if (after.seo[key] !== undefined && valuesDiffer(before.seo?.[key], after.seo[key])) {
        changes.push({ field: `seo.${key}`, from: before.seo?.[key] || null, to: after.seo[key] });
      }
    }
  }

  return changes;
}

async function recordRevision(
  postId: mongoose.Types.ObjectId | string,
  changedBy: string,
  action: 'created' | 'updated' | 'status_changed' | 'deleted',
  changes: RevisionChange[] = []
) {
  try {
    await BlogPostRevision.create({ post: postId, changedBy, action, changes });
  } catch (err) {
    // A missed history entry should never break the actual save/publish flow.
    console.error('[blog/revision] failed to record revision', err);
  }
}

// ─── SUPER ADMIN ────────────────────────────────────────────────────────────

// GET /api/blog/admin?status=&search=&category=&page=&limit=
export async function adminListPosts(req: Request, res: Response): Promise<void> {
  try {
    const status = cleanQueryString(req.query.status);
    const search = cleanQueryString(req.query.search);
    const category = cleanQueryString(req.query.category);
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);

    // Author accounts only ever see the posts they created.
    const scope = postScopeFilter(req);
    const filter: Record<string, any> = {};
    if (scope) filter.$and = [scope];
    if (status && ['draft', 'scheduled', 'published'].includes(status)) filter.status = status;
    if (category && mongoose.Types.ObjectId.isValid(category)) filter.category = category;
    if (search) {
      // Escaped: the admin's text is searched literally, never run as a pattern.
      const pattern = escapeRegex(search);
      filter.$or = [
        { title: { $regex: pattern, $options: 'i' } },
        { tags: { $regex: pattern, $options: 'i' } },
      ];
    }

    const total = await BlogPost.countDocuments(filter);
    // Legacy posts whose `category` is not an ObjectId make .populate() throw. That clean-up is
    // a one-time job (node scripts/fix-blog-category-types.js), not something to write on every list request.
    const posts = await BlogPost.find(filter)
      .populate('category', 'name slug')
      .populate('author', 'name position avatarUrl avatarKey')
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    await withResolvedAuthorAvatars(posts);

    const counts = await BlogPost.aggregate([
      { $match: scope ?? {} },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    const statusCounts = { draft: 0, scheduled: 0, published: 0 } as Record<string, number>;
    counts.forEach((c) => { statusCounts[c._id] = c.count; });

    // Only when something is scheduled: when the next one goes live, and whether any is stuck past its time.
    const scheduled = statusCounts.scheduled > 0 ? await getScheduleSummary() : { overdue: 0, nextAt: null };

    res.json({ total, page, limit, posts, statusCounts, scheduled });
  } catch (err: any) {
    console.error('[blog/admin/list]', err);
    if (err?.name === 'CastError') {
      console.error('[blog/admin/list] a post has a bad category value. Run once: node scripts/fix-blog-category-types.js');
      res.status(500).json({ message: 'Some posts have an invalid category. Run scripts/fix-blog-category-types.js once.' });
      return;
    }
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/blog/admin/:id
export async function adminGetPost(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    const post = await BlogPost.findById(id).populate('category', 'name slug').populate('author', 'name position avatarUrl avatarKey').lean();
    if (!post || !postVisible(req, post)) { res.status(404).json({ message: 'Post not found' }); return; }
    await withResolvedAuthorAvatar(post);
    res.json({ post });
  } catch (err: any) {
    console.error('[blog/admin/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/blog/admin/:id/revisions?page=&limit=
export async function adminListRevisions(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const page = Math.max(1, parseInt(String(req.query.page ?? '1')));
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? '10'))));

    const scope = postScopeFilter(req);
    if (scope && !(await BlogPost.exists({ _id: id, ...scope }))) {
      res.status(404).json({ message: 'Post not found' });
      return;
    }

    const filter = { post: id };
    const total = await BlogPostRevision.countDocuments(filter);
    const rows = await BlogPostRevision.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    // An edit can be by the super admin or by a staff/author account, so resolve the name from both.
    const revisions = await withAdminPerson(rows as any[], 'changedBy');

    res.json({ total, page, limit, revisions });
  } catch (err: any) {
    console.error('[blog/admin/revisions]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/blog/admin
export async function adminCreatePost(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const {
      title, subtitle, excerpt, content, coverImage,
      author: bodyAuthor, category, tags, status, seo, slug, scheduledAt,
    } = req.body;
    // Accounts linked to a blog author profile always write under that byline.
    const author = linkedBlogAuthor(req) ?? bodyAuthor;

    if (!title || !String(title).trim()) { res.status(400).json({ message: 'title is required' }); return; }
    if (!author || !mongoose.Types.ObjectId.isValid(author)) {
      res.status(400).json({ message: 'author is required — choose one from the managed authors list' });
      return;
    }
    if (category && !mongoose.Types.ObjectId.isValid(category)) {
      res.status(400).json({ message: 'category must be a valid category id — create one first' });
      return;
    }

    // Creating something already live or scheduled is Publish, not just Create.
    if (['scheduled', 'published'].includes(status) && !canPublish(req, 'blog')) {
      res.status(403).json({ message: PUBLISH_DENIED_MESSAGE, code: 'ADMIN_PERMISSION_DENIED' });
      return;
    }

    const finalSlug = await uniqueSlug(slug || title);
    const { wordCount, readingTime } = computeReadingStats(content || '');
    const finalStatus: BlogPostStatus = ['draft', 'scheduled', 'published'].includes(status) ? status : 'draft';
    let scheduledDate: Date | undefined;
    if (finalStatus === 'scheduled') {
      const parsed = parseScheduledAt(scheduledAt);
      if (!parsed.ok) { res.status(400).json({ message: parsed.message }); return; }
      scheduledDate = parsed.date;
    }

    const post = await BlogPost.create({
      title,
      slug: finalSlug,
      subtitle,
      excerpt: excerpt || stripHtml(content || '').slice(0, 200),
      content: content || '',
      coverImage,
      author,
      category: category || undefined,
      tags: Array.isArray(tags) ? tags : [],
      status: finalStatus,
      seo: seo || {},
      wordCount,
      readingTime,
      publishedAt: finalStatus === 'published' ? new Date() : undefined,
      scheduledAt: scheduledDate,
      createdBy: superAdminId,
    });

    await recordRevision(post._id, superAdminId, 'created');

    scanPost(String(post._id)).catch((err) => console.error('[internalLinks/scan]', err));

    const populated = await BlogPost.findById(post._id).populate('category', 'name slug').populate('author', 'name position avatarUrl avatarKey').lean();
    await withResolvedAuthorAvatar(populated);
    res.status(201).json({ message: 'Post created', post: populated });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A post with that slug already exists' }); return; }
    console.error('[blog/admin/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/blog/admin/:id
export async function adminUpdatePost(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const post = await BlogPost.findById(id);
    if (!post || !postVisible(req, post)) { res.status(404).json({ message: 'Post not found' }); return; }

    const {
      title, subtitle, excerpt, content, coverImage,
      author: bodyAuthor, category, tags, status, seo, slug, scheduledAt,
    } = req.body;
    // Accounts linked to a blog author profile always write under that byline.
    const author = linkedBlogAuthor(req) ?? bodyAuthor;

    if (category !== undefined && category !== null && category !== '' && !mongoose.Types.ObjectId.isValid(category)) {
      res.status(400).json({ message: 'category must be a valid category id' });
      return;
    }

    // Editing is Update; changing a post's status (publish / schedule / unpublish) is Publish.
    if (typeof status === 'string' && status !== post.status && ['draft', 'scheduled', 'published'].includes(status) && !canPublish(req, 'blog')) {
      res.status(403).json({ message: PUBLISH_DENIED_MESSAGE, code: 'ADMIN_PERMISSION_DENIED' });
      return;
    }

    // Snapshot the "before" state for the fields we're about to change,
    // so the revision log records a real from → to, not just "updated".
    const wasEverPublished = !!post.publishedAt; // only URLs that were public need a redirect
    const before = {
      title: post.title,
      subtitle: post.subtitle,
      excerpt: post.excerpt,
      slug: post.slug,
      status: post.status,
      scheduledAt: post.scheduledAt,
      content: post.content,
      category: post.category,
      tags: post.tags,
      coverImage: post.coverImage,
      author: post.author,
      seo: { title: post.seo?.title, description: post.seo?.description, focusKeyword: post.seo?.focusKeyword },
    };

    if (title !== undefined) post.title = title;
    if (subtitle !== undefined) post.subtitle = subtitle;
    if (content !== undefined) {
      post.content = content;
      const { wordCount, readingTime } = computeReadingStats(content);
      post.wordCount = wordCount;
      post.readingTime = readingTime;
    }
    if (excerpt !== undefined) post.excerpt = excerpt;
    if (coverImage !== undefined) post.coverImage = coverImage;
    if (author !== undefined) {
      if (author && !mongoose.Types.ObjectId.isValid(author)) {
        res.status(400).json({ message: 'author must be a valid author id' });
        return;
      }
      post.author = author;
    }
    if (category !== undefined) post.category = (category || undefined) as any;
    if (Array.isArray(tags)) post.tags = tags;
    if (seo !== undefined) post.seo = { ...post.seo, ...seo };

    if (slug !== undefined && slug !== post.slug) {
      post.slug = await uniqueSlug(slug, String(post._id));
    }

    if (status && ['draft', 'scheduled', 'published'].includes(status)) {
      post.status = status;
      // Only the FIRST publish sets the date. Unpublishing and republishing keeps the original,
      // so the post does not jump to the top of the list or change its public date.
      if (status === 'published' && !post.publishedAt) post.publishedAt = new Date();
      if (status === 'scheduled') {
        const parsed = parseScheduledAt(scheduledAt ?? post.scheduledAt);
        if (!parsed.ok) { res.status(400).json({ message: parsed.message }); return; }
        post.scheduledAt = parsed.date;
      } else {
        post.scheduledAt = undefined; // a draft or live post is not waiting for a date
      }
    }

    post.updatedBy = superAdminId as any;
    await post.save();

    // The slug was edited: keep the old public URL working (301 to the new one).
    if (post.slug !== before.slug) {
      try {
        await recordSlugChange({ oldSlug: before.slug, newSlug: post.slug, postId: post._id, wasEverPublic: wasEverPublished });
      } catch (err) {
        console.error('[blog/slug-redirect] failed to record redirect', err);
      }
    }

    const changes = diffPostFields(before, {
      title, subtitle, excerpt, content, category, tags, coverImage, author, seo,
      slug: post.slug !== before.slug ? post.slug : undefined,
      status: post.status !== before.status ? post.status : undefined,
      scheduledAt: post.scheduledAt ?? null,
    });
    if (changes.length > 0) {
      await recordRevision(post._id, superAdminId, 'updated', changes);
    }

    if (content !== undefined) {
      scanPost(String(post._id)).catch((err) => console.error('[internalLinks/scan]', err));
    }

    const populated = await BlogPost.findById(post._id).populate('category', 'name slug').populate('author', 'name position avatarUrl avatarKey').lean();
    await withResolvedAuthorAvatar(populated);
    res.json({ message: 'Post updated', post: populated });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A post with that slug already exists' }); return; }
    console.error('[blog/admin/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PATCH /api/blog/admin/:id/status  { status: 'draft'|'scheduled'|'published' }
export async function adminSetStatus(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { id } = req.params;
    const { status, scheduledAt } = req.body;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    if (!['draft', 'scheduled', 'published'].includes(status)) {
      res.status(400).json({ message: 'status must be draft, scheduled, or published' });
      return;
    }
    const post = await BlogPost.findById(id);
    if (!post || !postVisible(req, post)) { res.status(404).json({ message: 'Post not found' }); return; }

    const previousStatus = post.status;
    const previousScheduledAt = post.scheduledAt;
    post.status = status;
    if (status === 'published' && !post.publishedAt) post.publishedAt = new Date(); // keep the original date on republish
    if (status === 'scheduled') {
      const parsed = parseScheduledAt(scheduledAt ?? post.scheduledAt);
      if (!parsed.ok) { res.status(400).json({ message: parsed.message }); return; }
      post.scheduledAt = parsed.date;
    } else {
      post.scheduledAt = undefined;
    }
    post.updatedBy = superAdminId as any;
    await post.save();

    const statusChanges: RevisionChange[] = [];
    if (previousStatus !== status) statusChanges.push({ field: 'status', from: previousStatus, to: status });
    if (isoOrNull(previousScheduledAt) !== isoOrNull(post.scheduledAt)) {
      statusChanges.push({ field: 'scheduledAt', from: isoOrNull(previousScheduledAt), to: isoOrNull(post.scheduledAt) });
    }
    if (statusChanges.length > 0) {
      await recordRevision(post._id, superAdminId, 'status_changed', statusChanges);
    }

    // Same shape as every other admin endpoint: author and category populated, avatar link resolved.
    const populated = await BlogPost.findById(post._id).populate('category', 'name slug').populate('author', 'name position avatarUrl avatarKey').lean();
    await withResolvedAuthorAvatar(populated);
    res.json({ message: 'Status updated', post: populated });
  } catch (err: any) {
    console.error('[blog/admin/status]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/blog/admin/:id
export async function adminDeletePost(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    const scope = postScopeFilter(req);
    // Restricted accounts can only delete posts they may see; everyone else keeps the original unscoped delete.
    const post = scope
      ? await BlogPost.findOneAndDelete({ _id: id, ...scope })
      : await BlogPost.findByIdAndDelete(id);
    if (!post) { res.status(404).json({ message: 'Post not found' }); return; }
    await recordRevision(post._id, superAdminId, 'deleted');
    try { await clearRedirectsFor(post._id); } catch (err) { console.error('[blog/slug-redirect] cleanup failed', err); }
    // Old revisions for a deleted post are kept as an audit trail rather than
    // cascade-deleted — the history isn't the post, it's a record of what
    // happened to it.
    res.json({ message: 'Post deleted' });
  } catch (err: any) {
    console.error('[blog/admin/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── PUBLIC (consumed by the CRM marketing/blog frontend) ─────────────────────

// GET /api/blog?category=&tag=&search=&page=&limit=  (category = slug)
export async function publicListPosts(req: Request, res: Response): Promise<void> {
  try {
    const category = cleanQueryString(req.query.category);
    const tag = cleanQueryString(req.query.tag);
    const search = cleanQueryString(req.query.search);
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 12, 1, 50);

    const filter: Record<string, any> = { status: 'published' };
    if (tag) filter.tags = tag;
    if (search) filter.$text = { $search: search };

    if (category) {
      const cat = await BlogCategory.findOne({ slug: category }).lean();
      if (!cat) { res.set('Cache-Control', PUBLIC_CACHE_CONTROL); res.json({ total: 0, page, limit, posts: [] }); return; }
      filter.category = cat._id;
    }

    const total = await BlogPost.countDocuments(filter);
    const posts = await BlogPost.find(filter)
      .select('title slug subtitle excerpt coverImage author category tags publishedAt readingTime')
      .populate('category', 'name slug')
      .populate('author', 'name position avatarUrl avatarKey')
      .sort({ publishedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    await withPublicAuthorAvatars(posts);

    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    res.json({ total, page, limit, posts });
  } catch (err: any) {
    console.error('[blog/public/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/blog/:slug
export async function publicGetPost(req: Request, res: Response): Promise<void> {
  try {
    const { slug } = req.params;
    const post = await BlogPost.findOne({ slug, status: 'published' }).populate('category', 'name slug').populate('author', 'name position avatarUrl avatarKey').lean();
    if (!post) {
      // Not a live post. If it is the old URL of a renamed post, tell the app where it moved.
      const current = await resolveRedirectSlug(String(slug).toLowerCase());
      if (current) { res.set('Cache-Control', PUBLIC_CACHE_CONTROL); res.json({ redirectTo: current }); return; }
      res.status(404).json({ message: 'Post not found' });
      return;
    }
    await withPublicAuthorAvatar(post);

    // Related = same category or a shared tag. If the post has neither (or fewer than 3 match),
    // top up with the newest posts so "More like this" is never empty or random.
    const RELATED_FIELDS = 'title slug excerpt coverImage publishedAt readingTime';
    const relatedFilter = buildRelatedFilter(post as any);
    let related: any[] = relatedFilter
      ? await BlogPost.find(relatedFilter).select(RELATED_FIELDS).sort({ publishedAt: -1 }).limit(3).lean()
      : [];
    if (related.length < 3) {
      const exclude = [post._id, ...related.map((r) => r._id)];
      const more = await BlogPost.find({ status: 'published', _id: { $nin: exclude } })
        .select(RELATED_FIELDS)
        .sort({ publishedAt: -1 })
        .limit(3 - related.length)
        .lean();
      related = [...related, ...more];
    }

    res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    res.json({ post, related });
  } catch (err: any) {
    console.error('[blog/public/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}