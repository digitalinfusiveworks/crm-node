// One-off clean-up for blog posts. Safe to re-run.
//
//  1. Posts whose `category` is not a real ObjectId (left over from before categories
//     were a managed list) make the admin posts list fail. This clears that field.
//  2. Reports (does NOT change) any post whose slug is "admin" or "categories": those
//     words are fixed API routes, so such a post cannot be opened. Rename them in the editor.
//
// Usage:
//   node scripts/fix-blog-category-types.js --dry    (only show what it would do)
//   node scripts/fix-blog-category-types.js          (apply)

require('dotenv').config();
const mongoose = require('mongoose');

const RESERVED_SLUGS = ['admin', 'categories'];

async function main() {
  const dry = process.argv.includes('--dry');
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI not found in .env');

  await mongoose.connect(uri);
  console.log('Connected to MongoDB' + (dry ? ' (dry run: nothing will be changed)' : ''));

  const posts = mongoose.connection.collection('blogposts');

  const badFilter = { category: { $exists: true, $ne: null, $not: { $type: 'objectId' } } };
  const bad = await posts.find(badFilter).project({ title: 1, slug: 1, category: 1 }).toArray();
  console.log(`Posts with an invalid category value: ${bad.length}`);
  bad.forEach((p) => console.log(`  - "${p.title}" (${p.slug}) category=${JSON.stringify(p.category)}`));

  if (bad.length && !dry) {
    const res = await posts.updateMany(badFilter, { $unset: { category: '' } });
    console.log(`Cleared the category on ${res.modifiedCount} post(s).`);
  }

  const reserved = await posts.find({ slug: { $in: RESERVED_SLUGS } }).project({ title: 1, slug: 1 }).toArray();
  console.log(`Posts using a reserved slug: ${reserved.length}`);
  reserved.forEach((p) => console.log(`  - "${p.title}" has slug "${p.slug}". Change it in the blog editor.`));

  await mongoose.disconnect();
  console.log('Done.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
