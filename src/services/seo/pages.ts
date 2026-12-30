import mongoose from 'mongoose';
import SeoPage, { ISeoPage } from '../../models/SeoPage';
import SeoIssue from '../../models/SeoIssue';
import BlogPost from '../../models/BlogPost';
import GlossaryTerm from '../../models/GlossaryTerm';
import SuperAdmin from '../../models/SuperAdmin';
import AdminStaff from '../../models/AdminStaff';
import { OPEN_ISSUE_STATUSES } from './constants';
import { detectPageType } from './pageTypes';

/** A site path: starts with "/", no query, no ":param" placeholders, only URL-safe characters. */
export const SITE_PATH = /^\/[A-Za-z0-9\-._~/%]*$/;

export interface StaticPageInput { path: string; title: string; category?: string; kind?: string }

export function sanitizeStaticPages(input: unknown): { pages: Array<{ path: string; title: string; category: string }>; rejected: string[] } {
  const pages: Array<{ path: string; title: string; category: string }> = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(input)) return { pages, rejected: ['pages must be a list'] };
  for (const raw of input.slice(0, 1000)) {
    const path = typeof raw?.path === 'string' ? raw.path.trim() : '';
    const title = typeof raw?.title === 'string' ? raw.title.trim().slice(0, 160) : '';
    if (!path || !SITE_PATH.test(path) || path.length > 300 || path.includes('..') || !title || raw?.kind === 'pattern') { rejected.push(String(path || '(empty)')); continue; }
    if (seen.has(path)) continue;
    seen.add(path);
    pages.push({ path, title, category: typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim().slice(0, 80) : 'Other' });
  }
  return { pages, rejected };
}

/** Register the admin's catalogue of static public pages. Existing pages keep their audit history, keywords and confirmed type. */
export async function syncStaticPages(pages: Array<{ path: string; title: string; category: string }>): Promise<{ created: number; updated: number }> {
  if (!pages.length) return { created: 0, updated: 0 };
  const res = await SeoPage.bulkWrite(
    pages.map((p) => ({
      updateOne: {
        filter: { path: p.path },
        update: {
          $set: { title: p.title, category: p.category, isActive: true },
          $setOnInsert: { source: 'static', pageType: detectPageType(p.path, 'static'), pageTypeConfirmed: false, seoAuditEnabled: true, auditStatus: 'never', latestSeoScore: null, secondaryKeywords: [], openIssueCount: 0, verifiedIssueCount: 0, totalIssueCount: 0 },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );
  return { created: res.upsertedCount || 0, updated: res.modifiedCount || 0 };
}

async function syncCollection(kind: 'blog' | 'glossary'): Promise<{ created: number; deactivated: number }> {
  const Model: any = kind === 'blog' ? BlogPost : GlossaryTerm;
  const label = kind === 'blog' ? 'Blogs' : 'Glossary';
  const prefix = kind === 'blog' ? '/blog/' : '/glossary/';
  const liveIds: mongoose.Types.ObjectId[] = [];
  let created = 0;
  let batch: any[] = [];
  const flush = async () => {
    if (!batch.length) return;
    const r = await SeoPage.bulkWrite(batch, { ordered: false });
    created += r.upsertedCount || 0;
    batch = [];
  };
  const cursor = Model.find({ status: 'published' }).select('title slug').lean().cursor();
  for await (const doc of cursor as any) {
    liveIds.push(doc._id);
    batch.push({
      updateOne: {
        filter: { path: `${prefix}${doc.slug}` },
        update: {
          $set: { title: doc.title, category: label, source: kind, refId: doc._id, isActive: true },
          $setOnInsert: { pageType: detectPageType(`${prefix}${doc.slug}`, kind), pageTypeConfirmed: false, seoAuditEnabled: true, auditStatus: 'never', latestSeoScore: null, secondaryKeywords: [], openIssueCount: 0, verifiedIssueCount: 0, totalIssueCount: 0 },
        },
        upsert: true,
      },
    });
    if (batch.length >= 500) await flush();
  }
  await flush();
  // A post that was unpublished or deleted is no longer a public page; keep its history but stop listing it.
  const off = await SeoPage.updateMany({ source: kind, isActive: true, refId: { $nin: liveIds } }, { $set: { isActive: false } });
  return { created, deactivated: off.modifiedCount || 0 };
}

/** Mirror published blog posts and glossary terms into the page list (they stay in their own collections). */
export async function syncContentPages(): Promise<{ blog: { created: number; deactivated: number }; glossary: { created: number; deactivated: number } }> {
  return { blog: await syncCollection('blog'), glossary: await syncCollection('glossary') };
}

/** Find the SEO page for a path, registering it first if it is a live blog post or glossary term. */
export async function resolvePageByPath(path: string): Promise<ISeoPage | null> {
  if (!SITE_PATH.test(path) || path.includes('..')) return null;
  const existing = await SeoPage.findOne({ path });
  if (existing) return existing;
  const m = path.match(/^\/(blog|glossary)\/([^/]+)$/);
  if (!m) return null;
  const kind = m[1] as 'blog' | 'glossary';
  const Model: any = kind === 'blog' ? BlogPost : GlossaryTerm;
  const doc: any = await Model.findOne({ slug: decodeURIComponent(m[2]).toLowerCase(), status: 'published' }).select('title slug').lean();
  if (!doc) return null;
  try {
    return await SeoPage.create({ path, title: doc.title, category: kind === 'blog' ? 'Blogs' : 'Glossary', source: kind, refId: doc._id, pageType: detectPageType(path, kind) });
  } catch (err: any) {
    if (err?.code === 11000) return SeoPage.findOne({ path });
    throw err;
  }
}

/** Recount a page's issues after any change to them. */
export async function refreshPageIssueCounts(pageId: mongoose.Types.ObjectId | string): Promise<void> {
  const id = new mongoose.Types.ObjectId(String(pageId));
  const rows = await SeoIssue.aggregate([{ $match: { publicPageId: id } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  let open = 0; let verified = 0; let total = 0;
  for (const r of rows) {
    total += r.n;
    if ((OPEN_ISSUE_STATUSES as string[]).includes(r._id)) open += r.n;
    if (r._id === 'verified') verified += r.n;
  }
  await SeoPage.updateOne({ _id: id }, { $set: { openIssueCount: open, verifiedIssueCount: verified, totalIssueCount: total } });
}

export interface AssignablePerson { id: string; name: string; email: string; type: 'superadmin' | 'staff'; role: string }

/** People an issue can be assigned to: super admins, and staff who can work on SEO issues. */
export async function listAssignablePeople(): Promise<AssignablePerson[]> {
  const [supers, staff] = await Promise.all([
    SuperAdmin.find({ isActive: { $ne: false } }).select('name email').lean(),
    AdminStaff.find({ isActive: true, $or: [{ 'permissions.seoFixes.read': true }, { 'permissions.seoAudit.read': true }] }).select('name email permissions').lean(),
  ]);
  return [
    ...supers.map((p: any) => ({ id: String(p._id), name: p.name, email: p.email, type: 'superadmin' as const, role: 'Super admin' })),
    ...staff.map((p: any) => ({
      id: String(p._id), name: p.name, email: p.email, type: 'staff' as const,
      role: p.permissions?.seoAudit?.update ? 'SEO manager' : p.permissions?.seoFixes ? 'Developer' : 'Viewer',
    })),
  ].sort((a, b) => a.name.localeCompare(b.name));
}

export async function personName(id: string): Promise<string> {
  const [a, b] = await Promise.all([SuperAdmin.findById(id).select('name').lean(), AdminStaff.findById(id).select('name').lean()]);
  return (a as any)?.name || (b as any)?.name || 'Unknown';
}
