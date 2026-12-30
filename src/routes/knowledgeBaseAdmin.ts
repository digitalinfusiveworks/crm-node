import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { requireAdminPermission, getAdminStaff } from '../middleware/adminAccess';
import { hasAdminPermission } from '../config/adminPermissions';
import { requireKnowledgeBaseStaff } from '../services/knowledgeBase/access';
import AdminStaff from '../models/AdminStaff';
import SuperAdmin from '../models/SuperAdmin';
import { KbError, plain, renderMedia, slugify } from '../services/knowledgeBase/content';
import {
  Article, Category, Revision, articleEvent, flushEvents, articlePath, buildRevision, kbBase, categoryInput, db, distribution, lockCheck, writeKb,
  insertWorkingRevision, objectId, pageInput, prepareKb, publish, regexText, revisionInput, workingInfo,
} from '../services/knowledgeBase/store';

const router = Router();
const moduleName = 'knowledgeBase';
const categoriesPermission = 'knowledgeBaseTaxonomy';
const actor = (req: Request) => objectId((req as Request & { userId: string }).userId);
const superAdmin = (req: Request) => !getAdminStaff(req);
const ownOnly = (req: Request) => {
  const staff = getAdminStaff(req);
  return staff?.type === 'author' || staff?.ownPostsOnly === true
    || hasAdminPermission(staff?.permissions, 'knowledgeBaseAuthor', 'read');
};
const scope = (req: Request) => ownOnly(req) ? { ownerId: actor(req) } : {};
const privileged = (req: Request) => superAdmin(req) || (!ownOnly(req)
  && hasAdminPermission(getAdminStaff(req)?.permissions, moduleName, 'publish'));

export function kbHandler(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await prepareKb();
      await flushEvents();
      await fn(req, res);
    } catch (error) {
      if (error instanceof KbError) {
        res.status(error.status).json({ message: error.message, field: error.field });
      } else if ((error as { code?: number }).code === 11000) {
        res.status(409).json({ message: 'This slug or path is already reserved.', field: 'slug' });
      } else {
        console.error('[knowledge-base]', error);
        res.status(503).json({ message: 'The Knowledge Base is temporarily unavailable.' });
      }
    }
  };
}

router.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  next();
});
router.use(requireKnowledgeBaseStaff);

async function getArticle(req: Request) {
  const article = await db().articles.findOne({
    _id: objectId(req.params.id), ...scope(req), ...(!superAdmin(req) && { status: { $ne: 'deleted' } }),
  });
  if (!article) throw new KbError(404, 'Article not found.');
  return article;
}

async function getRevision(article: Article) {
  const revision = await db().revisions.findOne({ _id: article.workingRevisionId, articleId: article._id });
  if (!revision) throw new KbError(404, 'Revision not found.');
  return revision;
}

async function create(req: Request, source = req.body, action = 'create') {
  const id = new Types.ObjectId();
  const ownerId = actor(req);
  const now = new Date();
  const revision = await buildRevision(source, id, 1, ownerId, await chosenAuthor(req, source.authorId, ownerId));
  const article: Article = {
    _id: id, ownerId, workingRevisionId: revision._id, working: workingInfo(revision), revisionNo: 1,
    pendingEvents: [articleEvent(ownerId, id, action, revision._id)],
    lockVersion: 1, status: 'draft', live: null, paths: [], publicAliases: [], createdAt: now, updatedAt: now,
  };
  const c = db();
  await insertWorkingRevision(revision);
  await c.articles.insertOne(article);
  return { article, revision };
}

async function chosenAuthor(req: Request, value: unknown, current: Types.ObjectId) {
  if (!value || String(value) === String(current)) return current;
  if (!privileged(req)) throw new KbError(403, 'Changing the byline requires publish access.');
  const id = objectId(value, 'authorId');
  const staff = await AdminStaff.exists({ _id: id, isActive: true });
  if (!staff && !await SuperAdmin.exists({ _id: id, isActive: true })) {
    throw new KbError(422, 'Choose an active platform staff member.', 'authorId');
  }
  return id;
}

async function saveWorking(req: Request, article: Article, source: Record<string, unknown>, action: string, previous: Revision) {
  if (article.status === 'archived' || article.status === 'deleted') throw new KbError(409, 'Restore the article to draft first.');
  const actorId = actor(req);
  const revision = await buildRevision(source, article._id, article.revisionNo + 1, actorId,
    await chosenAuthor(req, source.authorId, article.working.authorId), previous);
  const updated = {
    workingRevisionId: revision._id, working: workingInfo(revision), revisionNo: revision.revisionNo,
    lockVersion: article.lockVersion + 1, status: 'draft' as const, updatedAt: new Date(),
  };
  const c = db();
  await insertWorkingRevision(revision);
  const event = articleEvent(actorId, article._id, action, revision._id);
  const saved = await c.articles.updateOne({ _id: article._id, lockVersion: article.lockVersion }, {
    $set: updated, $push: { pendingEvents: event },
  });
  if (!saved.matchedCount) throw new KbError(409, 'The article changed. Reload it before saving.');
  return { article: { ...article, ...updated }, revision };
}

// Questions visitors asked that found no exact answer, most frequent first: the list of what the guides are missing.
router.get('/search-misses', kbHandler(async (req, res) => {
  const { page, limit, skip } = pageInput(req.query);
  const store = db().searchMisses;
  const [items, total] = await Promise.all([
    store.find({}).sort({ count: -1, lastAt: -1 }).skip(skip).limit(limit).toArray(), store.countDocuments({}),
  ]);
  res.json({ items: items.map(item => ({ query: item.query, count: item.count, state: item.state, firstAt: item.firstAt, lastAt: item.lastAt })),
    total, page, limit });
}));
router.delete('/search-misses', requireAdminPermission(moduleName, 'write'), kbHandler(async (req, res) => {
  const query = plain(req.query.query, 160, 'query').toLowerCase();
  if (!query) throw new KbError(422, 'Choose the question to remove.', 'query');
  await db().searchMisses.deleteOne({ _id: query });
  res.json({ ok: true });
}));

router.get('/overview', kbHandler(async (req, res) => {
  const c = db();
  const [counts, published, recent, staff, supers] = await Promise.all([
    c.articles.aggregate<{ _id: string; count: number }>([{ $match: scope(req) }, { $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    c.articles.countDocuments({ ...scope(req), live: { $ne: null } }),
    c.audit.find(ownOnly(req) ? { actorId: actor(req), articleId: { $exists: true } } : {}).sort({ at: -1 }).limit(15).toArray(),
    privileged(req) ? AdminStaff.find({ isActive: true }).select('name').lean() : [],
    privileged(req) ? SuperAdmin.find({ isActive: true }).select('name').lean() : [],
  ]);
  const permissions = getAdminStaff(req)?.permissions;
  res.json({
    counts: { total: counts.reduce((total, row) => row._id === 'deleted' ? total : total + row.count, 0),
      ...Object.fromEntries(counts.map(row => [row._id, row.count])), published },
    recent: recent.map(({ result, publishKey, ...event }) => event),
    authors: [...staff, ...supers],
    capabilities: {
      write: superAdmin(req) || hasAdminPermission(permissions, moduleName, 'write'),
      edit: superAdmin(req) || hasAdminPermission(permissions, moduleName, 'update') || (ownOnly(req) && hasAdminPermission(permissions, moduleName, 'write')),
      publish: privileged(req), delete: superAdmin(req), settings: superAdmin(req),
      taxonomy: superAdmin(req) || (!ownOnly(req) && hasAdminPermission(permissions, categoriesPermission, 'update')),
    },
  });
}));

router.get('/articles', kbHandler(async (req, res) => {
  const { page, limit, skip } = pageInput(req.query);
  const query = plain(req.query.q, 160, 'q');
  const filter: Record<string, unknown> = { ...scope(req), status: { $ne: 'deleted' } };
  if (req.query.status === 'published') filter.live = { $ne: null };
  else if (['draft', 'archived', 'deleted'].includes(String(req.query.status))) {
    if (req.query.status === 'deleted' && !superAdmin(req)) throw new KbError(403, 'Super Admin access required.');
    filter.status = req.query.status;
  }
  if (req.query.visibility) filter['working.visibility'] = plain(req.query.visibility, 20, 'visibility');
  if (req.query.author) filter['working.authorId'] = objectId(req.query.author, 'author');
  if (req.query.category) filter['working.categoryId'] = objectId(req.query.category, 'category');
  if (query) filter.$or = [{ 'working.title': regexText(query) }, { 'working.slug': regexText(query) }];
  if (req.query.from || req.query.to) {
    const range: Record<string, Date> = {};
    for (const [field, operator] of [['from', '$gte'], ['to', '$lt']] as const) {
      if (!req.query[field]) continue;
      const date = new Date(plain(req.query[field], 30, field));
      if (!Number.isFinite(date.getTime())) throw new KbError(400, 'Invalid update date.', field);
      if (field === 'to' && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query[field]))) date.setUTCDate(date.getUTCDate() + 1);
      range[operator] = date;
    }
    filter.updatedAt = range;
  }
  const orders: Record<string, 'updatedAt' | 'working.title' | 'live.publishedAt'> = {
    updated: 'updatedAt', title: 'working.title', published: 'live.publishedAt',
  };
  const sortField = Object.prototype.hasOwnProperty.call(orders, String(req.query.sort)) ? orders[String(req.query.sort)] : 'updatedAt';
  const articles = db().articles;
  const [items, total] = await Promise.all([
    articles.find(filter, { projection: { 'live.body': 0, 'live.tagText': 0, 'live.fingerprint': 0, pendingEvents: 0, publishReceipts: 0, paths: 0, publicAliases: 0 } })
      .sort({ [sortField]: req.query.direction === 'asc' ? 1 : -1, _id: 1 }).skip(skip).limit(limit).toArray(),
    articles.countDocuments(filter),
  ]);
  const authorIds = items.map(item => item.working.authorId);
  const [staff, supers] = await Promise.all([
    AdminStaff.find({ _id: { $in: authorIds } }, 'name').lean(),
    SuperAdmin.find({ _id: { $in: authorIds } }, 'name').lean(),
  ]);
  const names = new Map([...staff, ...supers].map(person => [String(person._id), person.name]));
  res.json({ items: items.map(item => ({ ...item, authorName: names.get(String(item.working.authorId)) })), total, page, limit });
}));

router.post('/articles', requireAdminPermission(moduleName, 'write'), kbHandler(async (req, res) => {
  res.status(201).json(await writeKb(async () => {
    return create(req);
  }));
}));

router.get('/articles/:id', kbHandler(async (req, res) => {
  const article = await getArticle(req);
  res.json({ article, revision: await getRevision(article) });
}));

const edit = requireAdminPermission(moduleName, 'write');
function checkEdit(req: Request) {
  if (!superAdmin(req) && !ownOnly(req) && !hasAdminPermission(getAdminStaff(req)?.permissions, moduleName, 'update')) {
    throw new KbError(403, 'Editing articles requires Update permission.');
  }
}

router.patch('/articles/:id', edit, kbHandler(async (req, res) => {
  checkEdit(req);
  res.json(await writeKb(async () => {
    const article = await getArticle(req);
    lockCheck(article, req.body);
    const from = await getRevision(article);
    return saveWorking(req, article, { ...revisionInput(from), ...req.body }, 'edit', from);
  }));
}));

router.post('/articles/:id/preview', kbHandler(async (req, res) => {
  const article = await getArticle(req);
  const revision = await getRevision(article);
  res.json({ title: revision.title, summary: revision.summary, html: renderMedia(revision) + revision.sanitizedHtml, headings: revision.headings });
}));

router.post('/articles/:id/duplicate', edit, kbHandler(async (req, res) => {
  res.status(201).json(await writeKb(async () => {
    const article = await getArticle(req);
    if (article.status === 'deleted') throw new KbError(409, 'Restore the deleted article first.');
    const revision = await getRevision(article);
    return create(req, {
      ...revisionInput(revision), authorId: undefined, visibility: 'internal', indexable: false, sitemap: false,
      title: revision.title.slice(0, 153) + ' (copy)', slug: revision.slug.slice(0, 130) + '-copy-' + new Types.ObjectId().toString(),
    }, 'duplicate');
  }));
}));

router.post('/articles/:id/publish', kbHandler(async (req, res) => {
  if (!privileged(req)) throw new KbError(403, 'Publish permission required.');
  const revisionId = objectId(req.body.revisionId, 'revisionId');
  const key = plain(req.get('Idempotency-Key') || req.body.idempotencyKey, 100, 'idempotencyKey') || undefined;
  res.json(await writeKb(async () => {
    const article = await getArticle(req);
    if (key) {
      const prior = article.publishReceipts?.find(receipt => receipt.publishKey === key && receipt.actorId.equals(actor(req)))
        ?? await db().audit.findOne({ articleId: article._id, actorId: actor(req), publishKey: key });
      if (prior?.result) {
        if (!prior.revisionId?.equals(revisionId)) throw new KbError(409, 'This publish key belongs to a different revision.');
        return prior.result;
      }
    }
    lockCheck(article, req.body);
    if (!article.workingRevisionId.equals(revisionId)) throw new KbError(409, 'The selected revision is no longer current.');
    return publish(article, await getRevision(article), actor(req), key);
  }));
}));

function lifecycle(action: 'unpublish' | 'archive' | 'delete' | 'restore') {
  return kbHandler(async (req, res) => {
    if (action !== 'restore' && !(action === 'delete' ? superAdmin(req) : privileged(req))) {
      throw new KbError(403, 'You do not have permission for this action.');
    }
    const article = await writeKb(async () => {
        const current = await getArticle(req);
      lockCheck(current, req.body);
      if (action === 'restore') {
        if (!(current.status === 'deleted' ? superAdmin(req) : privileged(req))) throw new KbError(403, 'You do not have restore permission.');
        if (current.status !== 'archived' && current.status !== 'deleted') throw new KbError(409, 'Only archived or deleted articles can be restored.');
      }
      if (action !== 'restore' && current.status === 'deleted') throw new KbError(409, 'This article is already deleted.');
      if (action === 'archive' && current.status === 'archived') throw new KbError(409, 'This article is already archived.');
      if (action === 'unpublish' && !current.live) throw new KbError(409, 'This article is not live.');
      const status = action === 'archive' ? 'archived' : action === 'delete' ? 'deleted' : 'draft';
      const updated = { status, live: null, updatedAt: new Date(),
        deletedAt: action === 'delete' ? new Date() : null, lockVersion: current.lockVersion + 1 } as const;
      const c = db();
      const event = articleEvent(actor(req), current._id, action, current.workingRevisionId,
        current.live ? { distribution: { eventType: action, revisionId: null } } : {});
      const saved = await c.articles.updateOne({ _id: current._id, lockVersion: current.lockVersion }, {
        $set: updated, $push: { pendingEvents: event },
      });
      if (!saved.matchedCount) throw new KbError(409, 'The article changed. Reload it before continuing.');
      return { ...current, ...updated };
    });
    res.json({ article });
  });
}
router.post('/articles/:id/unpublish', lifecycle('unpublish'));
router.post('/articles/:id/archive', lifecycle('archive'));
router.delete('/articles/:id', lifecycle('delete'));
router.post('/articles/:id/restore', lifecycle('restore'));

router.get('/articles/:id/versions', kbHandler(async (req, res) => {
  const article = await getArticle(req);
  const { page, limit, skip } = pageInput(req.query);
  const c = db();
  const filter = { articleId: article._id };
  const [items, total, events] = await Promise.all([
    c.revisions.find(filter, { projection: { title: 1, revisionNo: 1, createdAt: 1, createdBy: 1 } })
      .sort({ revisionNo: -1 }).skip(skip).limit(limit).toArray(),
    c.revisions.countDocuments(filter),
    c.audit.find(filter, { projection: { publishKey: 0, result: 0 } }).sort({ at: -1 }).limit(30).toArray(),
  ]);
  res.json({ items, total, page, limit, events });
}));

router.post('/articles/:id/versions/:versionId/restore', edit, kbHandler(async (req, res) => {
  checkEdit(req);
  res.json(await writeKb(async () => {
    const article = await getArticle(req);
    lockCheck(article, req.body);
    const previous = await db().revisions.findOne({ _id: objectId(req.params.versionId), articleId: article._id });
    if (!previous) throw new KbError(404, 'Revision not found.');
    const c = db();
    const root = previous.categoryId ? await c.categories.findOne({ _id: previous.categoryId, parentId: null }) : null;
    const sub = root && previous.subcategoryId
      ? await c.categories.findOne({ _id: previous.subcategoryId, parentId: root._id }) : null;
    const tags = await c.tags.find({ _id: { $in: previous.tags } }, { projection: { _id: 1 } }).toArray();
    return saveWorking(req, article, {
      ...revisionInput(previous), categoryId: root?._id.toString(), subcategoryId: sub?._id.toString(), tags: tags.map(item => String(item._id)),
    }, 'restore-revision', previous);
  }));
}));

router.get('/categories', kbHandler(async (_req, res) => {
  res.json({ items: await db().categories.find().sort({ sortOrder: 1, name: 1 }).toArray() });
}));
router.get('/tags', kbHandler(async (_req, res) => {
  res.json({ items: await db().tags.find().sort({ name: 1 }).toArray() });
}));

const taxonomyGuard = requireAdminPermission(categoriesPermission, 'update');
function taxonomyAllowed(req: Request) {
  if (ownOnly(req)) throw new KbError(403, 'Taxonomy management requires editor access.');
}

async function changeCategory(req: Request, action: 'create' | 'edit' | 'delete') {
  const c = db();
  const id = action === 'create' ? new Types.ObjectId() : objectId(req.params.id);
  const current = action === 'create' ? undefined : await c.categories.findOne({ _id: id }) ?? undefined;
  if (action !== 'create' && !current) throw new KbError(404, 'Category not found.');
  const next = categoryInput(req.body, current);
  const liveFilter = { $or: [{ 'live.categoryId': id }, { 'live.subcategoryId': id }] };
  const parentChanged = Boolean(current && String(current.parentId) !== String(next.parentId));
  if (next.parentId) {
    const parent = await c.categories.findOne({ _id: next.parentId, parentId: null });
    if (!parent || next.parentId.equals(id) || await c.categories.countDocuments({ parentId: id })) {
      throw new KbError(422, 'Categories can only be nested one level.', 'parentId');
    }
  }
  if (action === 'delete' && await c.categories.countDocuments({ parentId: id })) {
    throw new KbError(409, 'Move or delete the subcategories first.');
  }
  if ((action === 'delete' || !next.active || parentChanged) && await c.articles.countDocuments(liveFilter)) {
    throw new KbError(409, 'Reassign or unpublish live articles first.');
  }
  if (await c.categoryRedirects.findOne({ _id: await categoryPath(next), targetId: { $ne: id } })) {
    throw new KbError(409, 'The category path is reserved by a redirect.', 'slug');
  }
  if (action === 'delete') {
    await c.categories.deleteOne({ _id: id });
  } else if (!current) {
    await c.categories.insertOne({ _id: id, ...next, createdAt: next.updatedAt });
  } else {
    const children = current.parentId ? [] : await c.categories.find({ parentId: id }).toArray();
    const previousPath = await categoryPath(current);
    const nextPath = await categoryPath(next);
    if (await c.categories.findOne({ parentId: next.parentId, slug: next.slug, _id: { $ne: id } })) {
      throw new KbError(409, 'This category slug is already in use.', 'slug');
    }
    if (previousPath !== nextPath) {
      for await (const item of c.articles.find(liveFilter)) {
        if (!item.live) continue;
        const revision = await c.revisions.findOne({ _id: item.live.revisionId });
        const root = item.live.categoryId.equals(id) ? next : await c.categories.findOne({ _id: item.live.categoryId });
        const sub = item.live.subcategoryId?.equals(id) ? next
          : item.live.subcategoryId ? await c.categories.findOne({ _id: item.live.subcategoryId }) : null;
        if (!revision || !root) throw new KbError(409, 'A live article has inconsistent taxonomy.');
        const destination = articlePath(root.slug, sub?.slug, revision.slug);
        if (await c.articles.findOne({ _id: { $ne: item._id }, paths: destination })) {
          throw new KbError(409, 'A destination article URL is already reserved.', 'slug');
        }
      }
    }
    if (previousPath !== nextPath) {
      const renames = [{ _id: id, previous: previousPath, next: nextPath },
        ...children.map(child => ({ _id: child._id, previous: `${previousPath}/${child.slug}`, next: `${nextPath}/${child.slug}` }))];
      for (const rename of renames) {
        if (await c.categoryRedirects.findOne({ _id: rename.next, targetId: { $ne: rename._id } })) {
          throw new KbError(409, 'A category path is reserved by a redirect.', 'slug');
        }
        await c.categoryRedirects.deleteOne({ _id: rename.next, targetId: rename._id });
        await c.categoryRedirects.updateOne({ _id: rename.previous }, { $set: { targetId: rename._id } }, { upsert: true });
      }
    }
    await c.categories.updateOne({ _id: id }, { $set: next });
    if (current.name !== next.name || current.slug !== next.slug) {
      const affected = c.articles.find(liveFilter);
      for await (const item of affected) {
        const live = item.live;
        if (!live) continue;
        const revision = await c.revisions.findOne({ _id: live.revisionId });
        const root = await c.categories.findOne({ _id: live.categoryId });
        const sub = live.subcategoryId ? await c.categories.findOne({ _id: live.subcategoryId }) : null;
        if (!revision || !root) throw new KbError(409, 'A live article has inconsistent taxonomy.');
        const path = articlePath(root.slug, sub?.slug, revision.slug);
        const aliases = new Set(item.publicAliases);
        if (live.visibility === 'public' && live.path !== path) aliases.add(live.path);
        if (live.visibility === 'public') aliases.add(path);
        await c.articles.updateOne({ _id: item._id }, {
          $set: { 'live.path': path, 'live.categoryText': [root.name, sub?.name].filter(Boolean).join(' '),
            'live.lastmod': next.updatedAt, publicAliases: [...aliases] },
          $addToSet: { paths: path },
        });
        await distribution(item._id, live.revisionId, 'category-update');
      }
    }
  }
  await c.audit.insertOne({ entityId: id, actorId: actor(req), action: `${action}-category`, at: new Date() });
  return { _id: id, ...next };
}

export async function categoryPath(category: Pick<Category, 'parentId' | 'slug'>) {
  const parent = category.parentId ? await db().categories.findOne({ _id: category.parentId }) : null;
  return parent ? `${kbBase}/${parent.slug}/${category.slug}` : `${kbBase}/${category.slug}`;
}

function taxonomyCategory(action: 'create' | 'edit' | 'delete') {
  return kbHandler(async (req, res) => {
    taxonomyAllowed(req);
    const category = await writeKb(() => changeCategory(req, action));
    res.status(action === 'create' ? 201 : 200).json({ category });
  });
}
router.post('/categories', taxonomyGuard, taxonomyCategory('create'));
router.patch('/categories/:id', taxonomyGuard, taxonomyCategory('edit'));
router.delete('/categories/:id', taxonomyGuard, taxonomyCategory('delete'));

function taxonomyTag(action: 'create' | 'edit' | 'delete') {
  return kbHandler(async (req, res) => {
    taxonomyAllowed(req);
    const tag = await writeKb(async () => {
        const c = db();
      const id = action === 'create' ? new Types.ObjectId() : objectId(req.params.id);
      const current = action === 'create' ? null : await c.tags.findOne({ _id: id });
      if (action !== 'create' && !current) throw new KbError(404, 'Tag not found.');
      if (action === 'delete') {
        const referenced = await c.articles.findOne({ 'live.tagIds': id });
        const drafts = await c.revisions.aggregate([
          { $match: { tags: id } },
          { $lookup: { from: 'kb_articles', localField: '_id', foreignField: 'workingRevisionId', as: 'working' } },
          { $match: { 'working.0': { $exists: true } } }, { $limit: 1 },
        ]).toArray();
        if (referenced || drafts.length) throw new KbError(409, 'Remove this tag from all working and live articles first.');
        await c.tags.deleteOne({ _id: id });
        await c.audit.insertOne({ entityId: id, actorId: actor(req), action: 'delete-tag', at: new Date() });
        return current;
      }
      const name = plain(req.body.name ?? current?.name, 80, 'name');
      if (!name) throw new KbError(422, 'Enter a tag name.', 'name');
      const next = { _id: id, name, slug: slugify(name) };
      if (!current) await c.tags.insertOne(next);
      else {
        await c.tags.updateOne({ _id: id }, { $set: { name, slug: next.slug } });
        for await (const article of c.articles.find({ 'live.tagIds': id })) {
          if (!article.live) continue;
          const tags = await c.tags.find({ _id: { $in: article.live.tagIds } }).toArray();
          await c.articles.updateOne({ _id: article._id }, { $set: { 'live.tagText': tags.map(t => t.name).join(' ') } });
        }
      }
      await c.audit.insertOne({ entityId: id, actorId: actor(req), action: `${action}-tag`, at: new Date() });
      return next;
    });
    res.status(action === 'create' ? 201 : 200).json({ tag });
  });
}
router.post('/tags', taxonomyGuard, taxonomyTag('create'));
router.patch('/tags/:id', taxonomyGuard, taxonomyTag('edit'));
router.delete('/tags/:id', taxonomyGuard, taxonomyTag('delete'));

function requireSettings(req: Request) {
  if (!superAdmin(req)) throw new KbError(403, 'Super Admin access required.');
}

router.get('/settings/staff', kbHandler(async (req, res) => {
  requireSettings(req);
  const { page, limit, skip } = pageInput(req.query);
  const search = plain(req.query.q, 100, 'q');
  const filter = { isActive: true, ...(search && { $or: [{ name: regexText(search) }, { email: regexText(search) }] }) };
  const [staff, total] = await Promise.all([
    AdminStaff.find(filter, 'name email type ownPostsOnly permissions').sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(),
    AdminStaff.countDocuments(filter),
  ]);
  res.json({ items: staff.map(person => {
    const permissions = person.permissions;
    const isAuthor = person.type === 'author' || person.ownPostsOnly;
    const scope = !hasAdminPermission(permissions, moduleName, 'read') ? 'none'
      : (isAuthor || hasAdminPermission(permissions, 'knowledgeBaseAuthor', 'read')) && hasAdminPermission(permissions, moduleName, 'write') ? 'author'
      : hasAdminPermission(permissions, moduleName, 'publish') ? 'editor' : 'reader';
    return { id: person._id, name: person.name, email: person.email, isAuthor, scope };
  }), page, limit, total });
}));

router.patch('/settings/staff/:id', kbHandler(async (req, res) => {
  requireSettings(req);
  const id = objectId(req.params.id);
  const role = req.body.role;
  if (!['none', 'reader', 'author', 'editor'].includes(role)) throw new KbError(422, 'Choose a valid Knowledge Base role.', 'role');
  const staff = await AdminStaff.findOne({ _id: id, isActive: true }, 'type ownPostsOnly').lean();
  if (!staff) throw new KbError(404, 'Platform staff member not found.');
  if (role === 'editor' && (staff.type === 'author' || staff.ownPostsOnly)) {
    throw new KbError(422, 'This staff account is restricted to author access.', 'role');
  }
  await writeKb(async () => {
    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {
      'permissions.knowledgeBase': 1, 'permissions.knowledgeBaseTaxonomy': 1, 'permissions.knowledgeBaseAuthor': 1,
    };
    if (role !== 'none') set['permissions.knowledgeBase'] = {
      read: true, ...(role === 'author' || role === 'editor' ? { write: true } : {}),
      ...(role === 'editor' ? { update: true, publish: true } : {}),
    };
    if (role === 'editor') set['permissions.knowledgeBaseTaxonomy'] = { read: true, update: true };
    if (role === 'author') set['permissions.knowledgeBaseAuthor'] = { read: true };
    for (const key of Object.keys(set)) delete unset[key];
    const result = await AdminStaff.updateOne({ _id: id, isActive: true }, { $set: set, $unset: unset });
    if (!result.matchedCount) throw new KbError(404, 'Platform staff member not found.');
    await db().audit.insertOne({ entityId: id, actorId: actor(req), action: `staff-access-${role}`, at: new Date() });
  });
  res.json({ role });
}));

export default router;
