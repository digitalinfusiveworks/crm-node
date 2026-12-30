/**
 * Starts ONE in-memory MongoDB for the whole integration run — a single-node
 * REPLICA SET, like Atlas in production, so code that uses multi-document
 * transactions (sprints, billing/payments, contracts, brand assets) runs the
 * same way it does in prod. Each test file
 * then connects to its own uniquely-named database on it (see integration.ts),
 * so files can run in parallel workers without sharing data.
 *
 * Set MONGOMS_SYSTEM_BINARY to use a locally installed `mongod` instead of the
 * binary mongodb-memory-server downloads on first run (useful on CI images
 * without internet access). Set TEST_MONGO_URI to skip the in-memory server
 * entirely and use an existing (throwaway!) MongoDB.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';

export default async function globalSetup(): Promise<void> {
  // One id per run: every worker builds its database name from it (see integration.ts).
  process.env.__TEST_RUN_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  if (process.env.TEST_MONGO_URI) {
    process.env.__TEST_MONGO_BASE_URI = process.env.TEST_MONGO_URI;
    return;
  }
  // mongod can take longer than the library's 10 s default to become ready on slow disks / with antivirus or OneDrive scanning (Windows).
  const launchTimeout = Number(process.env.MONGOMS_START_TIMEOUT) || 90_000;
  const mongod = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, instanceOpts: [{ launchTimeout }] });
  (globalThis as any).__MONGOD__ = mongod;
  process.env.__TEST_MONGO_BASE_URI = mongod.getUri();
}
