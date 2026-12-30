import type { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';

import mongoose from 'mongoose';
import os from 'os';

export default async function globalTeardown(): Promise<void> {
  const mongod = (globalThis as any).__MONGOD__ as MongoMemoryReplSet | MongoMemoryServer | undefined;
  if (mongod) { await mongod.stop(); return; }
  // External server (TEST_MONGO_URI): drop this run's per-worker databases.
  const base = process.env.__TEST_MONGO_BASE_URI, run = process.env.__TEST_RUN_ID;
  if (!base || !run) return;
  const conn = await mongoose.createConnection(base, { runtimeAdapters: { os } } as any).asPromise();
  const { databases } = await conn.db!.admin().listDatabases();
  for (const d of databases) if (d.name.startsWith(`kf_test_${run}_`)) await conn.useDb(d.name).dropDatabase();
  await conn.close();
}
