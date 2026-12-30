import { Request, Response } from 'express';
import mongoose from 'mongoose';
import GlossaryTerm, { GlossaryTermStatus } from '../models/GlossaryTerm';
import GlossaryTermRevision from '../models/GlossaryTermRevision';
import GlossaryCategory from '../models/GlossaryCategory';
import { scanPost } from '../services/internalLinkScanner';
import { withAdminPerson } from '../services/adminPeople';
import { canPublish, PUBLISH_DENIED_MESSAGE } from '../middleware/adminAccess';
import { escapeRegex, cleanQueryString, clampInt } from '../services/blogRules';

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
  let slug = slugify(base) || 'term';
  let n = 1;
  // Keep trying suffixes until we find one that isn't taken by another term.
  while (
    await GlossaryTerm.exists({ slug, ...(ignoreId ? { _id: { $ne: ignoreId } } : {}) })
  ) {
    n += 1;
    slug = `${slugify(base) || 'term'}-${n}`;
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

function diffTermFields(before: any, after: Record<string, any>): RevisionChange[] {
  const changes: RevisionChange[] = [];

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
  termId: mongoose.Types.ObjectId | string,
  changedBy: string,
  action: 'created' | 'updated' | 'status_changed' | 'deleted',
  changes: RevisionChange[] = []
) {
  try {
    await GlossaryTermRevision.create({ term: termId, changedBy, action, changes });
  } catch (err) {
    // A missed history entry should never break the actual save/publish flow.
    console.error('[glossary/revision] failed to record revision', err);
  }
}

// ─── SUPER ADMIN ────────────────────────────────────────────────────────────

// GET /api/glossary/admin?status=&search=&category=&page=&limit=
export async function adminListTerms(req: Request, res: Response): Promise<void> {
  try {
    const status = cleanQueryString(req.query.status);
    const search = cleanQueryString(req.query.search);
    const category = cleanQueryString(req.query.category);
    const page = clampInt(req.query.page, 1, 1, 100000);
    const limit = clampInt(req.query.limit, 20, 1, 100);

    const filter: Record<string, any> = {};
    if (status && ['draft', 'scheduled', 'published'].includes(status)) filter.status = status;
    if (category && mongoose.Types.ObjectId.isValid(category)) filter.category = category;
    if (search) {
      // Escaped: the admin's text is searched literally, never run as a pattern
      // (an unescaped "(" used to make this endpoint return a 500).
      const pattern = escapeRegex(search);
      filter.$or = [
        { title: { $regex: pattern, $options: 'i' } },
        { tags: { $regex: pattern, $options: 'i' } },
      ];
    }

    const total = await GlossaryTerm.countDocuments(filter);
    // .populate() throws if `category` holds a leftover non-ObjectId value —
    // sanitize any such records first, same guard the blog module uses.
    await GlossaryTerm.updateMany(
      { category: { $exists: true, $ne: null, $not: { $type: 'objectId' } } },
      { $unset: { category: '' } }
    );
    const terms = await GlossaryTerm.find(filter)
      .populate('category', 'name slug')
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    const counts = await GlossaryTerm.aggregate([
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    const statusCounts = { draft: 0, scheduled: 0, published: 0 } as Record<string, number>;
    counts.forEach((c) => { statusCounts[c._id] = c.count; });

    res.json({ total, page, limit, terms, statusCounts });
  } catch (err: any) {
    console.error('[glossary/admin/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/glossary/admin/:id
export async function adminGetTerm(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    const term = await GlossaryTerm.findById(id).populate('category', 'name slug').lean();
    if (!term) { res.status(404).json({ message: 'Term not found' }); return; }
    res.json({ term });
  } catch (err: any) {
    console.error('[glossary/admin/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/glossary/admin/:id/revisions?page=&limit=
export async function adminListRevisions(req: Request, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const page = Math.max(1, parseInt(String(req.query.page ?? '1')));
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? '10'))));

    const filter = { term: id };
    const total = await GlossaryTermRevision.countDocuments(filter);
    const rows = await GlossaryTermRevision.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    // Edits can be by the super admin or by a staff account, so resolve the name from both.
    const revisions = await withAdminPerson(rows as any[], 'changedBy');

    res.json({ total, page, limit, revisions });
  } catch (err: any) {
    console.error('[glossary/admin/revisions]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/glossary/admin
export async function adminCreateTerm(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const {
      title, subtitle, excerpt, content, coverImage,
      category, tags, status, seo, slug, scheduledAt,
    } = req.body;

    if (!title || !String(title).trim()) { res.status(400).json({ message: 'title is required' }); return; }
    if (category && !mongoose.Types.ObjectId.isValid(category)) {
      res.status(400).json({ message: 'category must be a valid category id — create one first' });
      return;
    }

    // Creating something already live or scheduled is Publish, not just Create.
    if (['scheduled', 'published'].includes(status) && !canPublish(req, 'glossary')) {
      res.status(403).json({ message: PUBLISH_DENIED_MESSAGE, code: 'ADMIN_PERMISSION_DENIED' });
      return;
    }

    const finalSlug = await uniqueSlug(slug || title);
    const { wordCount, readingTime } = computeReadingStats(content || '');
    const finalStatus: GlossaryTermStatus = ['draft', 'scheduled', 'published'].includes(status) ? status : 'draft';

    const term = await GlossaryTerm.create({
      title,
      slug: finalSlug,
      subtitle,
      excerpt: excerpt || stripHtml(content || '').slice(0, 200),
      content: content || '',
      coverImage,
      category: category || undefined,
      tags: Array.isArray(tags) ? tags : [],
      status: finalStatus,
      seo: seo || {},
      wordCount,
      readingTime,
      publishedAt: finalStatus === 'published' ? new Date() : undefined,
      scheduledAt: finalStatus === 'scheduled' ? scheduledAt : undefined,
      createdBy: superAdminId,
    });

    await recordRevision(term._id, superAdminId, 'created');

    scanPost(String(term._id), 'glossary').catch((err) => console.error('[internalLinks/scan]', err));

    const populated = await GlossaryTerm.findById(term._id).populate('category', 'name slug').lean();
    res.status(201).json({ message: 'Term created', term: populated });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A term with that slug already exists' }); return; }
    console.error('[glossary/admin/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PUT /api/glossary/admin/:id
export async function adminUpdateTerm(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }

    const term = await GlossaryTerm.findById(id);
    if (!term) { res.status(404).json({ message: 'Term not found' }); return; }

    const {
      title, subtitle, excerpt, content, coverImage,
      category, tags, status, seo, slug, scheduledAt,
    } = req.body;

    if (category !== undefined && category !== null && category !== '' && !mongoose.Types.ObjectId.isValid(category)) {
      res.status(400).json({ message: 'category must be a valid category id' });
      return;
    }

    // Editing is Update; changing a term's status (publish / schedule / unpublish) is Publish.
    if (typeof status === 'string' && status !== term.status && ['draft', 'scheduled', 'published'].includes(status) && !canPublish(req, 'glossary')) {
      res.status(403).json({ message: PUBLISH_DENIED_MESSAGE, code: 'ADMIN_PERMISSION_DENIED' });
      return;
    }

    // Snapshot the "before" state for the fields we're about to change,
    // so the revision log records a real from → to, not just "updated".
    const before = {
      title: term.title,
      subtitle: term.subtitle,
      excerpt: term.excerpt,
      slug: term.slug,
      status: term.status,
      content: term.content,
      category: term.category,
      tags: term.tags,
      coverImage: term.coverImage,
      seo: { title: term.seo?.title, description: term.seo?.description, focusKeyword: term.seo?.focusKeyword },
    };

    if (title !== undefined) term.title = title;
    if (subtitle !== undefined) term.subtitle = subtitle;
    if (content !== undefined) {
      term.content = content;
      const { wordCount, readingTime } = computeReadingStats(content);
      term.wordCount = wordCount;
      term.readingTime = readingTime;
    }
    if (excerpt !== undefined) term.excerpt = excerpt;
    if (coverImage !== undefined) term.coverImage = coverImage;
    if (category !== undefined) term.category = (category || undefined) as any;
    if (Array.isArray(tags)) term.tags = tags;
    if (seo !== undefined) term.seo = { ...term.seo, ...seo };

    if (slug !== undefined && slug !== term.slug) {
      term.slug = await uniqueSlug(slug, String(term._id));
    }

    if (status && ['draft', 'scheduled', 'published'].includes(status)) {
      const wasPublished = term.status === 'published';
      term.status = status;
      if (status === 'published' && !wasPublished) term.publishedAt = new Date();
      if (status === 'scheduled') term.scheduledAt = scheduledAt || term.scheduledAt;
    }

    term.updatedBy = superAdminId as any;
    await term.save();

    const changes = diffTermFields(before, {
      title, subtitle, excerpt, content, category, tags, coverImage, seo,
      slug: term.slug !== before.slug ? term.slug : undefined,
      status: term.status !== before.status ? term.status : undefined,
    });
    if (changes.length > 0) {
      await recordRevision(term._id, superAdminId, 'updated', changes);
    }

    if (content !== undefined) {
      scanPost(String(term._id), 'glossary').catch((err) => console.error('[internalLinks/scan]', err));
    }

    const populated = await GlossaryTerm.findById(term._id).populate('category', 'name slug').lean();
    res.json({ message: 'Term updated', term: populated });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A term with that slug already exists' }); return; }
    console.error('[glossary/admin/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PATCH /api/glossary/admin/:id/status  { status: 'draft'|'scheduled'|'published' }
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
    const term = await GlossaryTerm.findById(id);
    if (!term) { res.status(404).json({ message: 'Term not found' }); return; }

    const previousStatus = term.status;
    const wasPublished = term.status === 'published';
    term.status = status;
    if (status === 'published' && !wasPublished) term.publishedAt = new Date();
    if (status === 'scheduled') term.scheduledAt = scheduledAt || term.scheduledAt;
    term.updatedBy = superAdminId as any;
    await term.save();

    if (previousStatus !== status) {
      await recordRevision(term._id, superAdminId, 'status_changed', [
        { field: 'status', from: previousStatus, to: status },
      ]);
    }

    res.json({ message: 'Status updated', term });
  } catch (err: any) {
    console.error('[glossary/admin/status]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// DELETE /api/glossary/admin/:id
export async function adminDeleteTerm(req: Request, res: Response): Promise<void> {
  try {
    const superAdminId = String((req as any).userId);
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(id))) { res.status(400).json({ message: 'Invalid id' }); return; }
    const term = await GlossaryTerm.findByIdAndDelete(id);
    if (!term) { res.status(404).json({ message: 'Term not found' }); return; }
    await recordRevision(term._id, superAdminId, 'deleted');
    // Old revisions for a deleted term are kept as an audit trail rather than
    // cascade-deleted — the history isn't the term, it's a record of what
    // happened to it.
    res.json({ message: 'Term deleted' });
  } catch (err: any) {
    console.error('[glossary/admin/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── PUBLIC (consumed by the CRM marketing/glossary frontend) ─────────────────

// GET /api/glossary?category=&tag=&search=&page=&limit=  (category = slug)
export async function publicListTerms(req: Request, res: Response): Promise<void> {
  try {
    const { category, tag, search } = req.query as { category?: string; tag?: string; search?: string };
    const page = Math.max(1, parseInt(String(req.query.page ?? '1')));
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? '12'))));

    const filter: Record<string, any> = { status: 'published' };
    if (tag) filter.tags = tag;
    if (search) filter.$text = { $search: search };

    if (category) {
      const cat = await GlossaryCategory.findOne({ slug: category }).lean();
      if (!cat) { res.json({ total: 0, page, limit, terms: [] }); return; }
      filter.category = cat._id;
    }

    const total = await GlossaryTerm.countDocuments(filter);
    const terms = await GlossaryTerm.find(filter)
      .select('title slug subtitle excerpt coverImage category tags publishedAt readingTime')
      .populate('category', 'name slug')
      .sort({ title: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    res.json({ total, page, limit, terms });
  } catch (err: any) {
    console.error('[glossary/public/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/glossary/:slug
export async function publicGetTerm(req: Request, res: Response): Promise<void> {
  try {
    const { slug } = req.params;
    const term = await GlossaryTerm.findOne({ slug, status: 'published' }).populate('category', 'name slug').lean();
    if (!term) { res.status(404).json({ message: 'Term not found' }); return; }

    const related = await GlossaryTerm.find({
      status: 'published',
      _id: { $ne: term._id },
      $or: [{ category: term.category }, { tags: { $in: term.tags } }],
    })
      .select('title slug excerpt coverImage publishedAt readingTime')
      .sort({ title: 1 })
      .limit(3)
      .lean();

    res.json({ term, related });
  } catch (err: any) {
    console.error('[glossary/public/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}