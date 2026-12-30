/**
 * One-off: apply the "keep full results for the newest N audits of each page" rule to audits that already exist.
 *
 * New audits apply the rule themselves (src/services/seo/retention.ts, called at the end of every audit). That only
 * cleans a page when the page is audited again, so older pages keep their history until then. This script does the
 * whole database in one go, using the SAME rule: per page, completed audits newest first (createdAt, then _id); every
 * audit after the newest N loses its check rows and is marked detailsPurgedAt. The run record (date, score, summary)
 * stays. Issues are not touched. Safe to run again.
 *
 * Usage (from the CRM-backend folder; uses MONGO_URI from .env):
 *   node scripts/purge-seo-old-runs.cjs                        DRY RUN: how many audits / rows / MB would go
 *   node scripts/purge-seo-old-runs.cjs --apply --db=<name>    do it
 * N comes from SEO_KEEP_DETAILED_RUNS (1-100, default 5), exactly like the server.
 * Removing rows does not shrink the size Atlas shows (MongoDB reuses the space); it stops the growth.
 */
require("dotenv").config();
const mongoose = require("mongoose");

// Same rule as keepDetailedRuns() in src/services/seo/retention.ts
function keepDetailedRuns(env = process.env.SEO_KEEP_DETAILED_RUNS) {
  const n = Number(env);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 5;
}

// Per page, the audits that fall outside the newest `keep`. Exported so it can be tested without a database.
const oldRunsPipeline = (keep) => [
  { $match: { status: "completed", detailsPurgedAt: { $exists: false } } },
  { $sort: { createdAt: -1, _id: -1 } },
  { $group: { _id: "$publicPageId", ids: { $push: "$_id" } } },
  { $project: { old: { $slice: ["$ids", keep, 1000000] } } },
  { $match: { "old.0": { $exists: true } } },
];
module.exports = { keepDetailedRuns, oldRunsPipeline };

const mb = (n) => (n / 1e6).toFixed(1);
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

async function main() {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI not found in .env");
  const apply = process.argv.includes("--apply");
  const confirm = (process.argv.find((a) => a.startsWith("--db=")) || "").split("=")[1];
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  console.log("Database:", db.databaseName);
  if (apply && confirm !== db.databaseName) throw new Error(`Refusing to write: pass --db=${db.databaseName} to confirm.`);

  const keep = keepDetailedRuns();
  const runs = db.collection("seoauditruns");
  const results = db.collection("seocheckresults");
  console.log(`Rule: keep full results for the newest ${keep} completed audits of each page.\n`);

  const perPage = await runs.aggregate(oldRunsPipeline(keep)).toArray();
  const oldIds = perPage.flatMap((p) => p.old);
  const total = await runs.countDocuments({ status: "completed" });
  console.log(`${total} completed audits in total; ${perPage.length} pages have more than ${keep}; ${oldIds.length} audits are older than the newest ${keep}.`);

  let rows = 0, bytes = 0;
  for (const part of chunks(oldIds, 500)) {
    const [g] = await results.aggregate([{ $match: { auditRunId: { $in: part } } }, { $group: { _id: null, rows: { $sum: 1 }, bytes: { $sum: { $bsonSize: "$$ROOT" } } } }]).toArray();
    if (g) { rows += g.rows; bytes += g.bytes; }
  }
  console.log(`Their check rows: ${rows} (${mb(bytes)} MB of data).`);
  if (!apply) { console.log(`\nDRY RUN - nothing changed. Add  --apply --db=${db.databaseName}  to remove them.`); await mongoose.disconnect(); return; }

  let deleted = 0, marked = 0;
  for (const part of chunks(oldIds, 500)) {
    const del = await results.deleteMany({ auditRunId: { $in: part } });
    const upd = await runs.updateMany({ _id: { $in: part } }, { $set: { detailsPurgedAt: new Date() } });
    deleted += del.deletedCount; marked += upd.modifiedCount;
  }
  console.log(`\nRemoved ${deleted} check rows and marked ${marked} audits as "details removed".`);
  const s = await db.command({ collStats: "seocheckresults" });
  console.log(`seocheckresults now: ${s.count} docs, data ${mb(s.size)} MB, on disk ${mb(s.storageSize)} MB, indexes ${mb(s.totalIndexSize)} MB`);
  await mongoose.disconnect();
}

if (require.main === module) main().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
