import { createHash, randomUUID } from 'crypto';
import mongoose, { Types } from 'mongoose';
import { KbError, plain, slugify, renderContent, videoEmbed, featuredImage } from './content';

export type Visibility = 'public' | 'authenticated' | 'internal';
export type Status = 'draft' | 'published' | 'archived' | 'deleted';
type Id = Types.ObjectId;
export interface Category {
  _id: Id; parentId: Id | null; name: string; slug: string; description: string; icon: string;
  sortOrder: number; active: boolean; metaTitle: string; metaDescription: string; createdAt: Date; updatedAt: Date;
}
interface Tag { _id: Id; name: string; slug: string; }
export interface Revision extends Awaited<ReturnType<typeof renderContent>> {
  _id: Id; articleId: Id; revisionNo: number; title: string; slug: string; summary: string;
  categoryId: Id | null; subcategoryId: Id | null; tags: Id[]; related: Id[];
  visibility: Visibility; indexable: boolean; sitemap: boolean; metaTitle: string; metaDescription: string;
  authorId: Id; featuredImage: string; imageAlt: string; video: string; embed: string; createdBy: Id; createdAt: Date;
}
type DraftInfo = Pick<Revision, 'title' | 'slug' | 'visibility' | 'categoryId' | 'subcategoryId' | 'authorId'>;
interface LiveInfo {
  revisionId: Id; fingerprint?: string; path: string; visibility: Visibility; indexable: boolean; sitemap: boolean;
  categoryId: Id; subcategoryId: Id | null; title: string; summary: string; body: string;
  categoryText: string; tagText: string; tagIds: Id[]; publishedAt: Date; lastmod: Date;
}
export interface Article {
  _id: Id; ownerId: Id; workingRevisionId: Id; lockVersion: number; revisionNo: number;
  status: Status; working: DraftInfo; live: LiveInfo | null; paths: string[]; publicAliases: string[];
  createdAt: Date; updatedAt: Date; deletedAt?: Date | null;
  pendingEvents?: ArticleEvent[]; publishReceipts?: Audit[];
}
export interface Audit {
  _id?: Id;
  articleId?: Id; entityId: Id; actorId: Id; action: string; revisionId?: Id;
  at: Date; publishKey?: string; result?: PublishResult;
}
interface PublishResult { articleId: Id; liveRevisionId: Id; canonicalPath: string; publishedAt: Date; lockVersion: number; distribution: string; }
interface Outbox { _id?: Id; articleId: Id; revisionId: Id | null; eventType: string; status: 'applied'; createdAt: Date; }
export interface ArticleEvent extends Audit { _id: Id; distribution?: { eventType: string; revisionId: Id | null }; }
type Input = Record<string, unknown>;
const reserved = new Set(['search', 'article']);

// Public URL prefix of the Knowledge Base on the marketing website. Articles used to live under
// `/help` (CRM app); `legacyBase` is only kept so old links and stored data can be migrated.
export const kbBase = '/knowledge-base';
export const legacyBase = '/help';

export function db() {
  const connection = mongoose.connection.db;
  if (!connection) throw new KbError(503, 'The Knowledge Base is temporarily unavailable.');
  return {
    articles: connection.collection<Article>('kb_articles'),
    revisions: connection.collection<Revision>('kb_article_versions'),
    categories: connection.collection<Category>('kb_categories'),
    tags: connection.collection<Tag>('kb_tags'),
    audit: connection.collection<Audit>('kb_audit_logs'),
    outbox: connection.collection<Outbox>('kb_outbox'),
    categoryRedirects: connection.collection<{ _id: string; targetId: Id }>('kb_category_redirects'),
    locks: connection.collection<{ _id: string; owner: string; expiresAt: Date }>('kb_write_locks'),
    settings: connection.collection<{ _id: string; version: number }>('kb_settings'),
    searchMisses: connection.collection<{ _id: string; query: string; count: number; state: string; firstAt: Date; lastAt: Date }>('kb_search_misses'),
  };
}

// Serialize CMS writes across API processes using ordinary MongoDB document updates.
// Leases renew while work is active and expire after an interrupted process exits.
export async function writeKb<T>(operation: () => Promise<T>): Promise<T> {
  const locks = db().locks;
  const owner = randomUUID();
  const deadline = Date.now() + 15_000;
  const leaseMs = 120_000;
  while (true) {
    const now = new Date();
    try {
      const acquired = await locks.findOneAndUpdate(
        { _id: 'cms', $or: [{ expiresAt: { $lte: now } }, { owner }] },
        { $set: { owner, expiresAt: new Date(Date.now() + leaseMs) } },
        { upsert: true, returnDocument: 'after' },
      );
      if (acquired?.owner === owner) break;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    if (Date.now() >= deadline) throw new KbError(503, 'Another Knowledge Base update is running. Try again.');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  let lost = false;
  let renewing = false;
  const heartbeat = setInterval(() => {
    if (renewing) return;
    renewing = true;
    locks.updateOne({ _id: 'cms', owner }, { $set: { expiresAt: new Date(Date.now() + leaseMs) } })
      .then(result => { if (!result.matchedCount) lost = true; })
      .catch(() => { lost = true; })
      .finally(() => { renewing = false; });
  }, 10_000);
  try {
    await flushEvents();
    const result = await operation();
    await flushEvents();
    if (lost) throw new KbError(503, 'The update could not be confirmed. Reload before retrying.');
    return result;
  } finally {
    clearInterval(heartbeat);
    await locks.deleteOne({ _id: 'cms', owner }).catch(error => console.error('[knowledge-base-lock]', error));
  }
}

export function articleEvent(actorId: Id, articleId: Id, action: string, revisionId?: Id,
  extra: Partial<ArticleEvent> = {}): ArticleEvent {
  return { _id: new Types.ObjectId(), actorId, entityId: articleId, articleId, action, revisionId, at: new Date(), ...extra };
}

// The article update durably stores its event beside the changed pointer. Audit
// and outbox copies can then be retried without replaying the content change.
export async function flushEvents() {
  const c = db();
  try {
    for await (const article of c.articles.find({ 'pendingEvents.0': { $exists: true } }).limit(100)) {
      for (const event of article.pendingEvents ?? []) {
        const { distribution: delivery, ...audit } = event;
        await c.audit.replaceOne({ _id: event._id }, audit, { upsert: true });
        if (delivery) {
          await c.outbox.replaceOne({ _id: event._id }, {
            articleId: article._id, revisionId: delivery.revisionId,
            eventType: delivery.eventType, status: 'applied', createdAt: event.at,
          }, { upsert: true });
        }
        await c.articles.updateOne({ _id: article._id }, { $pull: { pendingEvents: { _id: event._id } } });
      }
    }
  } catch (error) {
    console.error('[knowledge-base-audit-retry]', error);
  }
}

const seeds = ['Getting Started', 'CRM', 'Forms & Appointments', 'Client Management', 'Finance', 'HRMS',
  'Project Management', 'Marketing', 'Billing & Subscription', 'Account & Security', 'Roles & Permissions',
  'Integrations', 'Website & Hosting', 'Troubleshooting', 'FAQs'];

let initialization: Promise<void> | undefined;
async function initialize() {
  const c = db();
  await Promise.all([
    c.categoryRedirects.createIndex({ targetId: 1 }),
    c.categories.createIndex({ parentId: 1, slug: 1 }, { unique: true }),
    c.tags.createIndex({ slug: 1 }, { unique: true }),
    c.articles.createIndex({ paths: 1 }, { unique: true, partialFilterExpression: { 'paths.0': { $exists: true } } }),
    c.articles.createIndex({ publicAliases: 1, 'live.visibility': 1 }),
    c.articles.createIndex({ status: 1, updatedAt: -1 }),
    c.articles.createIndex({ ownerId: 1, updatedAt: -1 }),
    c.articles.createIndex({ 'live.visibility': 1, 'live.categoryId': 1, 'live.subcategoryId': 1 }),
    c.articles.createIndex({ 'live.title': 'text', 'live.summary': 'text', 'live.tagText': 'text', 'live.categoryText': 'text', 'live.body': 'text' },
      { default_language: 'none', weights: { 'live.title': 12, 'live.tagText': 7, 'live.categoryText': 5, 'live.summary': 4, 'live.body': 1 } }),
    c.revisions.createIndex({ articleId: 1, revisionNo: -1 }, { unique: true }),
    c.audit.createIndex({ articleId: 1, at: -1 }),
    c.audit.createIndex({ at: -1 }),
    c.audit.createIndex({ articleId: 1, actorId: 1, publishKey: 1 },
      { unique: true, partialFilterExpression: { publishKey: { $exists: true } } }),
    c.outbox.createIndex({ articleId: 1, createdAt: -1 }),
    c.searchMisses.createIndex({ count: -1, lastAt: -1 }),
  ]);
  await writeKb(async () => {
    if (await c.settings.findOne({ _id: 'seed-v1' })) return;
    const now = new Date();
    for (const [sortOrder, name] of seeds.entries()) {
      const slug = slugify(name);
      await c.categories.updateOne({ parentId: null, slug }, {
        $setOnInsert: { name, slug, parentId: null, sortOrder, active: true, description: '', icon: '',
          metaTitle: '', metaDescription: '', createdAt: now, updatedAt: now },
      }, { upsert: true });
    }
    await c.settings.updateOne({ _id: 'seed-v1' }, { $setOnInsert: { version: 1 } }, { upsert: true });
  });
  await writeKb(migratePaths);
}

// One-time move of stored URLs from `/help/...` to `/knowledge-base/...`. Old `/help` URLs keep
// working: the reader answers them with a 301 to the new address.
async function migratePaths() {
  const c = db();
  if (await c.settings.findOne({ _id: 'path-v2' })) return;
  const rewrite = (value: unknown) => ({ $cond: [
    { $regexMatch: { input: { $ifNull: [value, ''] }, regex: '^' + legacyBase + '/' } },
    { $concat: [kbBase, { $substrBytes: [value, legacyBase.length, 4096] }] }, value,
  ] });
  await c.articles.updateMany({}, [{ $set: {
    paths: { $map: { input: { $ifNull: ['$paths', []] }, as: 'p', in: rewrite('$$p') } },
    publicAliases: { $map: { input: { $ifNull: ['$publicAliases', []] }, as: 'p', in: rewrite('$$p') } },
    live: { $cond: [{ $eq: [{ $type: '$live' }, 'object'] }, { $mergeObjects: ['$live', { path: rewrite('$live.path') }] }, '$live'] },
  } }]);
  for await (const redirect of c.categoryRedirects.find({ _id: { $regex: '^' + legacyBase + '/' } })) {
    await c.categoryRedirects.updateOne({ _id: kbBase + redirect._id.slice(legacyBase.length) },
      { $set: { targetId: redirect.targetId } }, { upsert: true });
    await c.categoryRedirects.deleteOne({ _id: redirect._id });
  }
  await c.settings.updateOne({ _id: 'path-v2' }, { $setOnInsert: { version: 2 } }, { upsert: true });
}

export function prepareKb() {
  initialization ??= initialize().catch((error: unknown) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

export function objectId(value: unknown, field = 'id'): Id {
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) {
    throw new KbError(field === 'id' ? 404 : 422, 'Invalid identifier.', field);
  }
  return new Types.ObjectId(value);
}

export function idList(value: unknown, field: string): Id[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 30) throw new KbError(422, 'Choose up to 30 entries.', field);
  return Array.from(new Set(value.map(v => objectId(v, field).toString()))).map(v => objectId(v, field));
}

export function pageInput(input: Input) {
  const page = Number(input.page ?? 1);
  const limit = Number(input.limit ?? 20);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100_000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new KbError(400, 'Invalid pagination.');
  }
  return { page, limit, skip: (page - 1) * limit };
}

export function regexText(value: string) {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

function optionsId(value: unknown, field: string): Id | null {
  return value ? objectId(value, field) : null;
}


export function articlePath(category: string, subcategory: string | undefined, slug: string) {
  return `${kbBase}/${category}/${subcategory || 'article'}/${slug}`;
}

export function workingInfo(revision: Revision): DraftInfo {
  const { title, slug, visibility, categoryId, subcategoryId, authorId } = revision;
  return { title, slug, visibility, categoryId, subcategoryId, authorId };
}

export function revisionInput(revision: Revision): Input {
  return { ...revision, content: revision.sanitizedHtml, authorId: String(revision.authorId),
    categoryId: revision.categoryId?.toString(), subcategoryId: revision.subcategoryId?.toString(),
    tags: revision.tags.map(String), related: revision.related.map(String) };
}

export async function insertWorkingRevision(revision: Revision) {
  const c = db();
  const existing = await c.revisions.findOne({ articleId: revision.articleId, revisionNo: revision.revisionNo });
  if (existing) {
    const referenced = await c.articles.findOne({
      _id: revision.articleId, $or: [{ workingRevisionId: existing._id }, { 'live.revisionId': existing._id }],
    });
    if (referenced) throw new KbError(409, 'The article changed. Reload it before saving.');
    // An interrupted save may have written its revision before updating the article.
    await c.revisions.deleteOne({ _id: existing._id });
  }
  await c.revisions.insertOne(revision);
}

export async function buildRevision(input: Input, articleId: Id, revisionNo: number, actorId: Id,
  authorId: Id, previous?: Revision): Promise<Revision> {
  const title = plain(input.title, 160, 'title');
  if (!title) throw new KbError(422, 'Enter a title.', 'title');
  const visibility = input.visibility ?? 'internal';
  if (visibility !== 'public' && visibility !== 'authenticated' && visibility !== 'internal') {
    throw new KbError(422, 'Choose a visibility.', 'visibility');
  }
  const categoryId = optionsId(input.categoryId, 'categoryId');
  const subcategoryId = optionsId(input.subcategoryId, 'subcategoryId');
  const tags = idList(input.tags, 'tags');
  const related = idList(input.related, 'related').filter(id => !id.equals(articleId));
  const c = db();
  if (categoryId && !await c.categories.findOne({ _id: categoryId, parentId: null })) {
    throw new KbError(422, 'Choose an existing category.', 'categoryId');
  }
  if (subcategoryId && (!categoryId || !await c.categories.findOne({ _id: subcategoryId, parentId: categoryId }))) {
    throw new KbError(422, 'Choose a subcategory in the selected category.', 'subcategoryId');
  }
  if (tags.length !== await c.tags.countDocuments({ _id: { $in: tags } })) {
    throw new KbError(422, 'One or more tags no longer exist.', 'tags');
  }
  if (related.length !== await c.articles.countDocuments({ _id: { $in: related } })) {
    throw new KbError(422, 'One or more related articles could not be found.', 'related');
  }
  const imageAlt = plain(input.imageAlt, 300, 'imageAlt');
  return {
    _id: new Types.ObjectId(), articleId, revisionNo, authorId, createdBy: actorId, createdAt: new Date(),
    ...await renderContent(input.content, previous?.sanitizedHtml), title, slug: slugify(plain(input.slug, 160, 'slug') || title),
    summary: plain(input.summary, 500, 'summary'), categoryId, subcategoryId, related, tags, visibility,
    indexable: visibility === 'public' && input.indexable !== false,
    sitemap: visibility === 'public' && input.indexable !== false && input.sitemap !== false,
    metaTitle: plain(input.metaTitle, 160, 'metaTitle'), metaDescription: plain(input.metaDescription, 300, 'metaDescription'),
    featuredImage: await featuredImage(input.featuredImage, imageAlt, previous?.featuredImage), imageAlt, video: plain(input.video, 500, 'video'), embed: videoEmbed(input.video),
  };
}

export function lockCheck(article: Article, input: Input) {
  if (!Number.isSafeInteger(input.lockVersion) || input.lockVersion !== article.lockVersion) {
    throw new KbError(409, 'The article changed. Reload it before saving or publishing.');
  }
}

export async function distribution(articleId: Id, revisionId: Id | null, eventType: string) {
  // The reader, search index and sitemap read the authoritative projection in MongoDB.
  // No external index or page cache needs time to catch up.
  await db().outbox.insertOne({ articleId, revisionId, eventType, status: 'applied', createdAt: new Date() });
}

export async function publish(article: Article, revision: Revision, actorId: Id, publishKey: string | undefined): Promise<PublishResult> {
  if (article.status === 'deleted' || article.status === 'archived') throw new KbError(409, 'Restore the article to draft first.');
  if (!revision.categoryId) throw new KbError(422, 'Choose a category.', 'categoryId');
  if (!revision.summary) throw new KbError(422, 'Enter a short description.', 'summary');
  if (!revision.bodyText && !revision.sanitizedHtml.includes('<img')) throw new KbError(422, 'Add article content.', 'content');
  const c = db();
  const category = await c.categories.findOne({ _id: revision.categoryId, parentId: null, active: true });
  if (!category) throw new KbError(422, 'Choose an active category.', 'categoryId');
  const subcategory = revision.subcategoryId
    ? await c.categories.findOne({ _id: revision.subcategoryId, parentId: category._id, active: true }) : null;
  if (revision.subcategoryId && !subcategory) throw new KbError(422, 'Choose an active subcategory.', 'subcategoryId');
  const tags = await c.tags.find({ _id: { $in: revision.tags } }).toArray();
  if (tags.length !== revision.tags.length) throw new KbError(422, 'Remove unavailable tags.', 'tags');
  const now = new Date();
  const fingerprint = createHash('sha256').update(JSON.stringify([
    revision.title, revision.slug, revision.summary, revision.categoryId, revision.subcategoryId,
    revision.sanitizedHtml, revision.visibility, revision.indexable, revision.sitemap, revision.metaTitle,
    revision.metaDescription, revision.authorId, revision.featuredImage, revision.imageAlt, revision.embed,
    revision.tags, revision.related,
  ])).digest('hex');
  const unchanged = article.live?.fingerprint === fingerprint;
  const publishedAt = article.live?.publishedAt ?? now;
  const path = articlePath(category.slug, subcategory?.slug, revision.slug);
  const publicAliases = new Set(article.publicAliases);
  if (article.live?.visibility === 'public' && article.live.path !== path) publicAliases.add(article.live.path);
  if (revision.visibility === 'public') publicAliases.add(path);
  const paths = Array.from(new Set([...article.paths, path]));
  const live: LiveInfo = {
    revisionId: revision._id, fingerprint, path, visibility: revision.visibility, indexable: revision.indexable, sitemap: revision.sitemap,
    categoryId: category._id, subcategoryId: subcategory?._id ?? null, title: revision.title, summary: revision.summary,
    body: revision.bodyText, categoryText: [category.name, subcategory?.name].filter(Boolean).join(' '),
    tagText: tags.map(t => t.name).join(' '), tagIds: revision.tags, publishedAt,
    lastmod: unchanged && article.live?.path === path ? article.live.lastmod : now,
  };
  const result = { articleId: article._id, liveRevisionId: revision._id, canonicalPath: path, publishedAt,
    lockVersion: article.lockVersion + 1, distribution: 'applied' };
  const event = articleEvent(actorId, article._id, 'publish', revision._id, {
    ...(publishKey ? { publishKey, result } : {}), distribution: { eventType: 'publish', revisionId: revision._id },
  });
  const saved = await c.articles.updateOne({ _id: article._id, lockVersion: article.lockVersion }, {
    $set: { live, paths, publicAliases: [...publicAliases], status: 'published', updatedAt: now }, $inc: { lockVersion: 1 },
    $push: { pendingEvents: event, ...(publishKey ? { publishReceipts: { $each: [event], $slice: -50 } } : {}) },
  });
  if (!saved.matchedCount) throw new KbError(409, 'The article changed. Reload it before publishing.');
  return result;
}

export const sitemapChunk = 10_000;
export const sitemapFilter = { 'live.visibility': 'public' as const, 'live.indexable': true, 'live.sitemap': true };

export function categoryInput(input: Input, existing?: Category) {
  const name = plain(input.name ?? existing?.name, 100, 'name');
  if (!name) throw new KbError(422, 'Enter a category name.', 'name');
  const slug = slugify(plain(input.slug ?? existing?.slug, 160, 'slug') || name);
  if (reserved.has(slug)) throw new KbError(422, 'This category slug is reserved.', 'slug');
  const sortOrder = input.sortOrder ?? existing?.sortOrder ?? 0;
  if (typeof sortOrder !== 'number' || !Number.isSafeInteger(sortOrder) || Math.abs(sortOrder) > 10000) {
    throw new KbError(422, 'Enter a display order between -10000 and 10000.', 'sortOrder');
  }
  return {
    name, slug, sortOrder, active: typeof input.active === 'boolean' ? input.active : existing?.active ?? true,
    parentId: input.parentId === undefined ? existing?.parentId ?? null : optionsId(input.parentId, 'parentId'),
    description: plain(input.description ?? existing?.description, 500, 'description'),
    icon: plain(input.icon ?? existing?.icon, 40, 'icon'),
    metaTitle: plain(input.metaTitle ?? existing?.metaTitle, 160, 'metaTitle'),
    metaDescription: plain(input.metaDescription ?? existing?.metaDescription, 300, 'metaDescription'),
    updatedAt: new Date(),
  };
}
