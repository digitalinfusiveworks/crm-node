/**
 * One-off clean-up of the SeoCheckResult collection (seocheckresults).
 *
 * Why: four SEO rules (on.unique_title / html.title_unique, html.meta_unique, on.duplicate_content, on.cannibalization)
 * used to store EVERY other matching page path in `evidence.duplicates` / `evidence.pages`. One row could be 40-68 KB and
 * those rows were ~55% of the whole collection. New audits already store `{ count, sample[10] }` (see
 * src/services/seo/evaluators/helpers.ts capList). This script converts the rows written before that fix.
 *
 * Nothing is deleted: the real count is kept, plus the first 10 paths. The sentence shown to people (`finding`) is untouched.
 *
 * Usage (from the CRM-backend folder; uses MONGO_URI from .env):
 *   node scripts/trim-seo-check-results.cjs                         DRY RUN: what would change, how many bytes saved
 *   node scripts/trim-seo-check-results.cjs --apply --db=<name>     trim the rows in place
 *   node scripts/trim-seo-check-results.cjs --rebuild --db=<name>   copy to seocheckresults_rebuilt with only the needed index
 *   node scripts/trim-seo-check-results.cjs --swap --db=<name>      swap the rebuilt copy in; the old one is KEPT as a backup
 *
 * Trimming in place stops the growth but does not shrink the size Atlas shows (MongoDB reuses the freed space). The
 * rebuild + swap does. Do --rebuild/--swap when no audit is running (set SEO_AUDIT_WORKER_DISABLED=true and wait a minute).
 * Every write mode refuses to run unless --db=<name> matches the database in MONGO_URI.
 */
require("dotenv").config();
const mongoose = require("mongoose");

const SRC = "seocheckresults";
const REBUILT = "seocheckresults_rebuilt";
const KEEP = 10; // paths kept per list
const NEEDED_INDEX = { key: { auditRunId: 1, category: 1 }, name: "auditRunId_1_category_1" };

// ── the pure query pieces (exported so they can be tested without a database) ────────────────────────────────────────
// A list is only touched when it has MORE than KEEP entries, so the script is safe to run twice.
const FIELDS = ["duplicates", "pages"];
const matchFilter = () => ({ $or: FIELDS.map((f) => ({ [`evidence.${f}.${KEEP}`]: { $exists: true } })) });
const capExpr = (f) => ({
  $cond: [
    { $and: [{ $isArray: `$evidence.${f}` }, { $gt: [{ $size: `$evidence.${f}` }, KEEP] }] },
    { [f]: { count: { $size: `$evidence.${f}` }, sample: { $slice: [`$evidence.${f}`, KEEP] } } },
    {},
  ],
});
const newEvidence = () => ({ $mergeObjects: ["$evidence", ...FIELDS.map(capExpr)] });
module.exports = { matchFilter, newEvidence, KEEP };

const mb = (n) => (n / 1e6).toFixed(1);
const flag = (n) => process.argv.includes(`--${n}`);
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || "").split("=")[1];

async function stats(db, name) {
  const s = await db.command({ collStats: name });
  return `${s.count} docs, data ${mb(s.size)} MB, on disk ${mb(s.storageSize)} MB, indexes ${mb(s.totalIndexSize)} MB`;
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI not found in .env");
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
  const db = mongoose.connection.db;
  const col = db.collection(SRC);
  const writing = flag("apply") || flag("rebuild") || flag("swap");
  console.log("Database:", db.databaseName);

  if (writing && arg("db") !== db.databaseName) {
    throw new Error(`Refusing to write: pass --db=${db.databaseName} to confirm this is the database you mean.`);
  }

  console.log(`Before: ${await stats(db, SRC)}\n`);

  if (!writing || flag("apply")) {
    const [r] = await col.aggregate([
      { $match: matchFilter() },
      { $project: { before: { $bsonSize: "$evidence" }, after: { $bsonSize: newEvidence() } } },
      { $group: { _id: null, rows: { $sum: 1 }, before: { $sum: "$before" }, after: { $sum: "$after" } } },
    ]).toArray();
    if (!r) console.log("Nothing to trim: no row has a duplicate/pages list longer than", KEEP);
    else console.log(`${r.rows} rows have a list longer than ${KEEP}. Evidence ${mb(r.before)} MB -> ${mb(r.after)} MB (saves ${mb(r.before - r.after)} MB of data).`);
    if (!flag("apply")) { console.log("\nDRY RUN - nothing was changed. Add  --apply --db=" + db.databaseName + "  to trim."); }
    else if (r) {
      const res = await col.updateMany(matchFilter(), [{ $set: { evidence: newEvidence() } }]);
      console.log(`\nTrimmed ${res.modifiedCount} rows.`);
      console.log(`After:  ${await stats(db, SRC)}`);
      console.log("The size Atlas shows will only drop after --rebuild and --swap.");
    }
  }

  if (flag("rebuild")) {
    console.log(`Copying ${SRC} -> ${REBUILT} ...`);
    await col.aggregate([{ $match: {} }, { $out: REBUILT }]).toArray();
    const rebuilt = db.collection(REBUILT);
    await rebuilt.createIndex(NEEDED_INDEX.key, { name: NEEDED_INDEX.name });
    const [a, b] = [await col.countDocuments(), await rebuilt.countDocuments()];
    console.log(`Rebuilt: ${await stats(db, REBUILT)}`);
    console.log(a === b ? `Row counts match (${a}). Next: stop audits, then  --swap --db=${db.databaseName}`
      : `WARNING: counts differ (${a} vs ${b}) - audits wrote during the copy. Re-run --rebuild while no audit is running.`);
  }

  if (flag("swap")) {
    const rebuilt = db.collection(REBUILT);
    if (!(await db.listCollections({ name: REBUILT }).hasNext())) throw new Error(`${REBUILT} does not exist - run --rebuild first.`);
    const [a, b] = [await col.countDocuments(), await rebuilt.countDocuments()];
    if (a !== b) throw new Error(`Row counts differ (${a} vs ${b}). Audits wrote since the copy. Re-run --rebuild, then --swap straight away.`);
    const backup = `${SRC}_backup_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
    await col.rename(backup);
    await rebuilt.rename(SRC);
    console.log(`Swapped. The old collection is kept as "${backup}" (${await stats(db, backup)}).`);
    console.log(`Open the SEO audit screens and check a page's history. When happy, free the space with:  db.${backup}.drop()`);
  }

  await mongoose.disconnect();
}

if (require.main === module) main().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
