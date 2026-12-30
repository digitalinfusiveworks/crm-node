/**
 * Updates the blog posts in the database from a cleaned MongoDB export
 * (e.g. cubigent-prod.blogposts.cleaned.json).
 *
 * What it does
 *  - Matches posts by _id and updates ONLY: content, excerpt, seo, wordCount, readingTime
 *    (and only the ones that actually differ, so it is safe to re-run).
 *  - Leaves slug, title, author, category, tags, status, publishedAt, coverImage untouched.
 *  - Saves a backup of every post it is about to change to ./backups/ BEFORE writing.
 *  - Records a "updated" entry in the post's revision history (skip with --no-revisions).
 *  - Marks the sitemap / llms files as changed so they regenerate.
 *  - Posts that are in the database but missing from the file are only REPORTED.
 *    Pass --delete-missing to delete them (and their revisions) after backing them up.
 *
 * Usage (from the CRM-backend folder, with MONGO_URI in .env pointing at PRODUCTION):
 *   npx ts-node scripts/update-blog-posts-from-json.ts <file.json> --dry-run
 *   npx ts-node scripts/update-blog-posts-from-json.ts <file.json>
 *   npx ts-node scripts/update-blog-posts-from-json.ts <file.json> --delete-missing
 */
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import BlogPost from '../src/models/BlogPost';
import BlogPostRevision from '../src/models/BlogPostRevision';
import BlogSlugRedirect from '../src/models/BlogSlugRedirect';
import { notifyContentChanged } from '../src/services/seoVisibility/service';

dotenv.config();

const FIELDS = ['content', 'excerpt', 'seo', 'wordCount', 'readingTime'] as const;
const EJSON = (mongoose.mongo as any).BSON.EJSON;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const dry = args.includes('--dry-run');
  const deleteMissing = args.includes('--delete-missing');
  const withRevisions = !args.includes('--no-revisions');
  if (!file) throw new Error('Give the JSON file path: npx ts-node scripts/update-blog-posts-from-json.ts <file.json> [--dry-run]');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');

  const incoming: any[] = EJSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(incoming) || !incoming.length) throw new Error('The file must be a non-empty JSON array of posts.');

  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected to "${mongoose.connection.name}"${dry ? ' (DRY RUN: nothing will be changed)' : ''}`);

  const dbPosts = await BlogPost.find({}).lean();
  const byId = new Map(dbPosts.map((p: any) => [String(p._id), p]));
  const incomingIds = new Set(incoming.map((p) => String(p._id)));

  const toUpdate: { id: any; before: any; set: Record<string, unknown>; fields: string[] }[] = [];
  let unchanged = 0;
  const notInDb: string[] = [];
  for (const p of incoming) {
    const cur: any = byId.get(String(p._id));
    if (!cur) { notInDb.push(p.slug); continue; }
    const fields = FIELDS.filter((f) => !same(cur[f], p[f]));
    if (!fields.length) { unchanged++; continue; }
    const set: Record<string, unknown> = {};
    fields.forEach((f) => { set[f] = p[f]; });
    toUpdate.push({ id: cur._id, before: cur, set, fields: [...fields] });
  }
  const missing = dbPosts.filter((p: any) => !incomingIds.has(String(p._id)));

  console.log(`In file: ${incoming.length} | in database: ${dbPosts.length}`);
  console.log(`To update: ${toUpdate.length} | already up to date: ${unchanged}`);
  console.log(`In file but NOT in database (skipped, not inserted): ${notInDb.length}${notInDb.length ? ' -> ' + notInDb.slice(0, 10).join(', ') : ''}`);
  console.log(`In database but NOT in file: ${missing.length}${deleteMissing ? ' (will be DELETED)' : ' (left as they are; add --delete-missing to remove)'}`);
  missing.slice(0, 60).forEach((p: any) => console.log(`   - ${p.slug}`));

  if (dry) { await mongoose.disconnect(); console.log('Dry run finished. Nothing was changed.'); return; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(process.cwd(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const backup = path.join(dir, `blogposts-before-update-${stamp}.json`);
  const backupDocs = [...toUpdate.map((u) => u.before), ...(deleteMissing ? missing : [])];
  fs.writeFileSync(backup, EJSON.stringify(backupDocs, undefined, 2, { relaxed: false }));
  console.log(`Backup of ${backupDocs.length} post(s) saved: ${backup}`);

  if (toUpdate.length) {
    const res = await BlogPost.bulkWrite(toUpdate.map((u) => ({ updateOne: { filter: { _id: u.id }, update: { $set: u.set } } })));
    console.log(`Updated ${res.modifiedCount} post(s).`);
    if (withRevisions) {
      await BlogPostRevision.insertMany(
        toUpdate.map((u) => ({
          post: u.id,
          changedBy: u.before.updatedBy || u.before.createdBy,
          action: 'updated',
          changes: u.fields.map((f) => ({
            field: f,
            from: f === 'content' ? `(${String(u.before.content || '').length} chars)` : u.before[f] ?? null,
            to: f === 'content' ? `(${String(u.set.content || '').length} chars)` : u.set[f] ?? null,
          })),
        }))
      );
      console.log(`Recorded ${toUpdate.length} revision entr${toUpdate.length === 1 ? 'y' : 'ies'}.`);
    }
  }

  if (deleteMissing && missing.length) {
    const ids = missing.map((p: any) => p._id);
    const d = await BlogPost.deleteMany({ _id: { $in: ids } });
    const r = await BlogPostRevision.deleteMany({ post: { $in: ids } });
    const s = await BlogSlugRedirect.deleteMany({ post: { $in: ids } });
    console.log(`Deleted ${d.deletedCount} post(s), ${r.deletedCount} revision(s), ${s.deletedCount} slug redirect(s).`);
  }

  notifyContentChanged('blog');
  await new Promise((r) => setTimeout(r, 1500)); // let the sitemap "changed" flag write finish
  await mongoose.disconnect();
  console.log('Done. Sitemap / llms files will regenerate within a few minutes.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
