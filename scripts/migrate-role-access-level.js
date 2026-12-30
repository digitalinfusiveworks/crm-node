// One-off migration: backfill `accessLevel` on existing Role documents.
// Mapping: Admin -> Admin, Manager -> Manager, everything else (Rep, Marketing,
// Viewer, and any custom roles) -> Executive.
// Only touches documents that don't already have accessLevel set — safe to re-run.
//
// Usage:  node scripts/migrate-role-access-level.js

require('dotenv').config();
const mongoose = require('mongoose');

const ACCESS_LEVEL_MAP = {
  Admin: 'Admin',
  Manager: 'Manager',
};
const DEFAULT_LEVEL = 'Executive';

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI not found in .env');

  await mongoose.connect(uri);
  console.log('Connected to MongoDB');

  const roles = mongoose.connection.collection('roles');

  const toMigrate = await roles.find({ accessLevel: { $exists: false } }).toArray();
  console.log(`Found ${toMigrate.length} role(s) missing accessLevel`);

  let updated = 0;
  const summary = {};

  for (const role of toMigrate) {
    const level = ACCESS_LEVEL_MAP[role.name] || DEFAULT_LEVEL;
    await roles.updateOne({ _id: role._id }, { $set: { accessLevel: level } });
    updated++;
    const key = `${role.name} -> ${level}`;
    summary[key] = (summary[key] || 0) + 1;
  }

  console.log(`Updated ${updated} role(s):`);
  for (const [key, count] of Object.entries(summary)) {
    console.log(`  ${key} (x${count})`);
  }

  await mongoose.disconnect();
  console.log('Done');
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
