// Read-only report. Changes nothing.
//
// Run this BEFORE the scheduler goes live. The scheduler publishes every scheduled post whose time has
// passed, so any old scheduled posts (for example test data saved through the API before the editor
// could schedule) would go live the moment it starts. This lists them so you can fix them first.
//
// Usage:  node scripts/report-scheduled-blog-posts.js

require('dotenv').config();
const mongoose = require('mongoose');

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI not found in .env');
  await mongoose.connect(uri);

  const posts = mongoose.connection.collection('blogposts');
  const rows = await posts
    .find({ status: 'scheduled' })
    .project({ title: 1, slug: 1, scheduledAt: 1 })
    .sort({ scheduledAt: 1 })
    .toArray();

  const now = new Date();
  console.log(`Scheduled posts: ${rows.length}`);
  let due = 0;
  let noDate = 0;
  for (const p of rows) {
    let note;
    if (!p.scheduledAt) { note = 'NO DATE: will never publish. Open it in the editor and set a time, or save it as a draft.'; noDate += 1; }
    else if (p.scheduledAt <= now) { note = 'ALREADY DUE: the scheduler will publish this as soon as it starts.'; due += 1; }
    else note = 'in the future: will publish on time.';
    console.log(`  - "${p.title}" (/blog/${p.slug})  ${p.scheduledAt ? p.scheduledAt.toISOString() : '(no date)'}  ${note}`);
  }
  console.log(`\nSummary: ${due} already due, ${noDate} without a date, ${rows.length - due - noDate} in the future.`);
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
