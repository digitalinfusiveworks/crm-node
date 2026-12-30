import mongoose from 'mongoose';
import BlogPost from '../../models/BlogPost';
import GlossaryTerm from '../../models/GlossaryTerm';
import SeoVisibility, { ISeoVisibility, SeoVisibilityConfigShape } from '../../models/SeoVisibility';
import SeoVisibilityRevision from '../../models/SeoVisibilityRevision';
import SeoVisibilityAudit from '../../models/SeoVisibilityAudit';
import SeoFileSnapshot from '../../models/SeoFileSnapshot';
import { PUBLIC_ORIGIN, defaultConfig, normalizeConfig, diffConfig } from './config';
import { BuiltFile, GENERATOR_VERSION, buildLlms, buildRobots, buildSitemaps, etagOf, validateSet, ContentItem } from './build';

export interface Actor { id?: string; name?: string; isSuperAdmin?: boolean }

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string, public details?: unknown) { super(message); }
}

const oid = (id?: string) => (id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : undefined);

async function upsertDoc(): Promise<ISeoVisibility | null> {
  return SeoVisibility.findOneAndUpdate(
    { key: 'default' },
    { $setOnInsert: { published: defaultConfig(), publishedVersion: 1, dirtyReasons: [], dirtyAt: new Date(), activeGeneration: 0 } },
    { upsert: true, returnDocument: 'after' }
  );
}

export async function getDoc(): Promise<ISeoVisibility> {
  let doc: ISeoVisibility | null;
  try { doc = await upsertDoc(); } catch (e: any) { if (e?.code !== 11000) throw e; doc = await upsertDoc(); } // two requests creating it at once
  const existing = await SeoVisibilityRevision.exists({ version: doc!.publishedVersion });
  if (!existing) {
    try {
      await SeoVisibilityRevision.create({ version: doc!.publishedVersion, config: doc!.published, kind: 'initial', note: 'Initial configuration' });
    } catch (e: any) { if (e?.code !== 11000) throw e; }
  }
  return doc!;
}

async function audit(action: any, actor: Actor | undefined, data: { before?: unknown; after?: unknown; note?: string; version?: number }) {
  try {
    await SeoVisibilityAudit.create({ action, actorId: oid(actor?.id), actorName: actor?.name, ...data });
  } catch (e) { console.error('[seo-visibility] audit write failed', e); }
}

// ───────────────────────────── generation ─────────────────────────────

async function loadContent(): Promise<{ blogs: ContentItem[]; terms: ContentItem[] }> {
  const now = new Date();
  const q: any = { status: 'published', $or: [{ publishedAt: { $exists: false } }, { publishedAt: null }, { publishedAt: { $lte: now } }] };
  const [posts, terms] = await Promise.all([
    BlogPost.find(q).select('slug title excerpt updatedAt publishedAt category').populate('category', 'name slug').sort({ publishedAt: -1, slug: 1 }).lean(),
    GlossaryTerm.find(q).select('slug title excerpt updatedAt publishedAt category').populate('category', 'name slug').sort({ slug: 1 }).lean(),
  ]);
  const map = (x: any): ContentItem => ({ slug: x.slug, title: x.title, excerpt: x.excerpt, lastmod: x.updatedAt || x.publishedAt || null, cat: x.category && x.category.name ? { name: String(x.category.name), slug: String(x.category.slug || x.category.name) } : null });
  return { blogs: posts.map(map), terms: terms.map(map) };
}

export async function buildAll(config: SeoVisibilityConfigShape): Promise<{ files: BuiltFile[]; errors: string[] }> {
  const origin = PUBLIC_ORIGIN();
  const content = await loadContent();
  const input = { origin, config, ...content };
  const files: BuiltFile[] = [...buildSitemaps(input), buildRobots(config, origin)];
  const llms = buildLlms(input);
  if (llms) { files.push(llms.file); if (llms.full) files.push(llms.full); }
  const lm = new Date();
  for (const f of files) if (f.lastModified.getTime() === 0) f.lastModified = lm;
  return { files, errors: validateSet(files, origin, config) };
}

export interface RegenResult { ok: boolean; generation?: number; files?: number; errors?: string[] }

/**
 * Builds a complete new set from the PUBLISHED config + current content, validates it, writes it under a new
 * generation and flips the pointer atomically. On any failure the pointer is untouched, so the last known good set
 * keeps being served.
 */
export async function regenerate(reason: string, actor?: Actor): Promise<RegenResult> {
  const doc = await getDoc();
  const seenDirty = doc.dirtyAt;
  try {
    const { files, errors } = await buildAll(doc.published);
    if (errors.length) throw new HttpError(422, 'Generated files failed validation', 'VALIDATION_FAILED', errors);

    const gen = doc.activeGeneration + 1;
    await SeoFileSnapshot.insertMany(files.map((f) => ({
      generation: gen, name: f.name, contentType: f.contentType, body: f.body, etag: etagOf(f.body), urlCount: f.urlCount, lastModified: f.lastModified,
    })));
    // Atomic switch: only succeeds if nobody else advanced the generation meanwhile.
    const flipped = await SeoVisibility.findOneAndUpdate(
      { key: 'default', activeGeneration: doc.activeGeneration },
      {
        $set: { activeGeneration: gen, lastGeneratedAt: new Date(), lastGenerationOk: true, lastGenerationError: null, generatorVersion: GENERATOR_VERSION },
      },
      { returnDocument: 'after' }
    );
    if (!flipped) {
      await SeoFileSnapshot.deleteMany({ generation: gen });
      return { ok: true, generation: doc.activeGeneration, files: 0 }; // another instance already regenerated
    }
    // Clear the outbox flag only if nothing new arrived while we were building.
    if (seenDirty) await SeoVisibility.updateOne({ key: 'default', dirtyAt: seenDirty }, { $unset: { dirtyAt: 1 }, $set: { dirtyReasons: [] } });
    // Keep the previous generation as last-known-good; drop anything older.
    await SeoFileSnapshot.deleteMany({ generation: { $lt: gen - 1 } });
    await audit('regenerate', actor, { note: reason, after: { generation: gen, files: files.length } });
    return { ok: true, generation: gen, files: files.length };
  } catch (err: any) {
    const errors: string[] = Array.isArray(err?.details) ? err.details : [String(err?.message || err)];
    await SeoVisibility.updateOne({ key: 'default' }, { $set: { lastGenerationOk: false, lastGenerationError: errors.join('; ').slice(0, 1000), lastGeneratedAt: new Date() } });
    await audit('regenerate.failed', actor, { note: reason, after: { errors } });
    console.error('[seo-visibility] regeneration failed, keeping last known good files:', errors);
    return { ok: false, errors };
  }
}

/** Called by content hooks. One tiny write — the worker (or the next request) does the real work. */
export async function markDirty(reason: string): Promise<void> {
  try {
    await SeoVisibility.updateOne(
      { key: 'default' },
      { $set: { dirtyAt: new Date() }, $addToSet: { dirtyReasons: reason.slice(0, 60) } }
    );
  } catch (e) {
    console.error('[seo-visibility] markDirty failed', e);
  }
}

/** Fire-and-forget wrapper for controllers: never throws, never delays the response. */
export function notifyContentChanged(reason: string): void {
  void getDoc().then(() => markDirty(reason)).catch((e) => console.error('[seo-visibility] notify failed', e));
}

const RECONCILE_MS = 24 * 3600 * 1000;

/** Worker tick: regenerate when content changed since the last run, or when the daily reconcile is due. */
export async function runIfNeeded(now = new Date()): Promise<RegenResult | null> {
  const doc = await getDoc();
  const stale = !doc.lastGeneratedAt || now.getTime() - doc.lastGeneratedAt.getTime() >= RECONCILE_MS;
  const outdated = (doc.generatorVersion || 0) !== GENERATOR_VERSION; // new file format shipped: rebuild once after deploy
  if (doc.activeGeneration === 0 || doc.dirtyAt || !doc.lastGenerationOk || stale || outdated) {
    return regenerate(doc.dirtyAt ? `content:${doc.dirtyReasons.join(',') || 'changed'}` : outdated ? 'generator-upgrade' : stale ? 'daily-reconcile' : 'retry');
  }
  return null;
}

// ───────────────────────────── serving ─────────────────────────────

export async function getFile(name: string): Promise<{ body: string; contentType: string; etag: string; lastModified: Date } | null> {
  let doc = await getDoc();
  if (doc.activeGeneration === 0) {
    await regenerate('first-request');
    doc = await getDoc();
    if (doc.activeGeneration === 0) return null;
  }
  const snap = await SeoFileSnapshot.findOne({ generation: doc.activeGeneration, name }).lean();
  if (!snap) return null;
  return { body: snap.body, contentType: snap.contentType, etag: snap.etag, lastModified: snap.lastModified };
}

// ───────────────────────────── draft / publish / rollback ─────────────────────────────

export async function getState() {
  const doc = await getDoc();
  const snaps = doc.activeGeneration ? await SeoFileSnapshot.find({ generation: doc.activeGeneration }).select('name urlCount etag lastModified body').lean() : [];
  return {
    published: doc.published,
    publishedVersion: doc.publishedVersion,
    publishedAt: doc.publishedAt,
    draft: doc.draft || null,
    draftUpdatedAt: doc.draftUpdatedAt,
    draftUpdatedBy: doc.draftUpdatedBy ? String(doc.draftUpdatedBy) : null,
    diff: doc.draft ? diffConfig(doc.published, doc.draft) : [],
    health: {
      lastGeneratedAt: doc.lastGeneratedAt,
      lastGenerationOk: doc.lastGenerationOk,
      lastGenerationError: doc.lastGenerationError || null,
      pending: !!doc.dirtyAt,
      generation: doc.activeGeneration,
    },
    files: snaps.map((s) => ({ name: s.name, urlCount: s.urlCount, etag: s.etag, lastModified: s.lastModified, bytes: Buffer.byteLength(s.body) })),
  };
}

export async function saveDraft(input: any, actor: Actor) {
  const doc = await getDoc();
  const base = (doc.draft as SeoVisibilityConfigShape | null) || doc.published;
  const next = normalizeConfig(input, base);
  const changes = diffConfig(doc.published, next);
  if (!changes.length) {
    await SeoVisibility.updateOne({ key: 'default' }, { $set: { draft: null }, $unset: { draftUpdatedBy: 1, draftUpdatedAt: 1, draftBaseVersion: 1 } });
    return { draft: null, diff: [] };
  }
  await SeoVisibility.updateOne({ key: 'default' }, { $set: { draft: next, draftUpdatedBy: oid(actor.id), draftUpdatedAt: new Date(), draftBaseVersion: doc.publishedVersion } });
  await audit('draft.save', actor, { before: doc.draft || doc.published, after: next });
  return { draft: next, diff: changes };
}

export async function discardDraft(actor: Actor) {
  const doc = await getDoc();
  if (!doc.draft) return;
  await SeoVisibility.updateOne({ key: 'default' }, { $set: { draft: null }, $unset: { draftUpdatedBy: 1, draftUpdatedAt: 1, draftBaseVersion: 1 } });
  await audit('draft.discard', actor, { before: doc.draft });
}

/** Preview of what the DRAFT would produce, without publishing anything. */
export async function previewDraft(name?: string) {
  const doc = await getDoc();
  const config = (doc.draft as SeoVisibilityConfigShape | null) || doc.published;
  const { files, errors } = await buildAll(config);
  const list = files.map((f) => ({ name: f.name, urlCount: f.urlCount, bytes: Buffer.byteLength(f.body) }));
  const file = name ? files.find((f) => f.name === name) : undefined;
  return { usingDraft: !!doc.draft, errors, files: list, file: file ? { name: file.name, body: file.body } : undefined };
}

export async function publishDraft(actor: Actor, note?: string) {
  const doc = await getDoc();
  if (!doc.draft) throw new HttpError(409, 'There is no draft to publish', 'NO_DRAFT');
  if (doc.draftBaseVersion !== doc.publishedVersion) throw new HttpError(409, 'The live version changed after this draft was started. Discard and redo the draft.', 'STALE_DRAFT');
  // Four-eyes rule: staff cannot approve their own draft. A super admin may publish directly.
  if (!actor.isSuperAdmin && doc.draftUpdatedBy && actor.id && String(doc.draftUpdatedBy) === actor.id) {
    throw new HttpError(403, 'A different person must approve this change.', 'SELF_APPROVAL');
  }
  const draft = normalizeConfig(doc.draft, doc.published);
  const { errors } = await buildAll(draft);
  if (errors.length) throw new HttpError(422, 'The draft would produce invalid files, so it was not published.', 'VALIDATION_FAILED', errors);

  const before = doc.published;
  const version = doc.publishedVersion + 1;
  await SeoVisibilityRevision.create({ version, config: draft, note: note?.slice(0, 500), kind: 'publish', actorId: oid(actor.id), actorName: actor.name });
  const updated = await SeoVisibility.findOneAndUpdate(
    { key: 'default', publishedVersion: doc.publishedVersion },
    { $set: { published: draft, publishedVersion: version, publishedAt: new Date(), publishedBy: oid(actor.id), draft: null, dirtyAt: new Date() }, $unset: { draftUpdatedBy: 1, draftUpdatedAt: 1, draftBaseVersion: 1 } },
    { returnDocument: 'after' }
  );
  if (!updated) { await SeoVisibilityRevision.deleteOne({ version }); throw new HttpError(409, 'Another change was published first. Reload and try again.', 'CONFLICT'); }
  await audit('publish', actor, { before, after: draft, note, version });
  const regen = await regenerate(`publish v${version}`, actor);
  return { version, regenerated: regen.ok };
}

export async function listRevisions() {
  const revs = await SeoVisibilityRevision.find().sort({ version: -1 }).limit(100).select('-config').lean();
  return revs;
}

export async function getRevision(version: number) {
  const rev = await SeoVisibilityRevision.findOne({ version }).lean();
  if (!rev) throw new HttpError(404, 'Version not found');
  const doc = await getDoc();
  return { ...rev, diffFromLive: diffConfig(doc.published, rev.config as SeoVisibilityConfigShape) };
}

export async function rollbackTo(version: number, actor: Actor, note?: string) {
  const doc = await getDoc();
  const rev = await SeoVisibilityRevision.findOne({ version }).lean();
  if (!rev) throw new HttpError(404, 'Version not found');
  if (version === doc.publishedVersion) throw new HttpError(409, 'That version is already live', 'ALREADY_LIVE');
  const config = normalizeConfig(rev.config, defaultConfig());
  const { errors } = await buildAll(config);
  if (errors.length) throw new HttpError(422, 'That version would produce invalid files today, so it was not restored.', 'VALIDATION_FAILED', errors);
  const newVersion = doc.publishedVersion + 1;
  await SeoVisibilityRevision.create({ version: newVersion, config, kind: 'rollback', restoredFromVersion: version, note: note?.slice(0, 500), actorId: oid(actor.id), actorName: actor.name });
  const updated = await SeoVisibility.findOneAndUpdate(
    { key: 'default', publishedVersion: doc.publishedVersion },
    { $set: { published: config, publishedVersion: newVersion, publishedAt: new Date(), publishedBy: oid(actor.id), draft: null, dirtyAt: new Date() }, $unset: { draftUpdatedBy: 1, draftUpdatedAt: 1, draftBaseVersion: 1 } },
    { returnDocument: 'after' }
  );
  if (!updated) { await SeoVisibilityRevision.deleteOne({ version: newVersion }); throw new HttpError(409, 'Another change was published first. Reload and try again.', 'CONFLICT'); }
  await audit('rollback', actor, { before: doc.published, after: config, note, version: newVersion });
  const regen = await regenerate(`rollback to v${version}`, actor);
  return { version: newVersion, restoredFrom: version, regenerated: regen.ok };
}

export async function listAudit(limit = 100, skip = 0) {
  const [items, total] = await Promise.all([
    SeoVisibilityAudit.find().sort({ createdAt: -1 }).skip(skip).limit(Math.min(limit, 200)).lean(),
    SeoVisibilityAudit.countDocuments(),
  ]);
  return { items, total };
}
