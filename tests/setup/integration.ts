/**
 * Per-test-file lifecycle for the API integration suite:
 *   - external side effects (SMTP email, AWS S3, Socket.io pushes) are mocked
 *   - connects to this worker's database for the run (files on one worker run
 *     one after another, so they can share it; indexes are built only once)
 *   - wipes every collection before each test, then re-seeds the static
 *     Module catalogue the permission system depends on
 */
import mongoose from 'mongoose';
import crypto from 'crypto';
import os from 'os';

// Generous: while the other workers are still building their indexes, a test that takes 1 s can take more than a minute.
jest.setTimeout(240_000);

// Rate limits (e.g. 10 sign-ups an hour per address) are covered by their own unit tests; here they would only
// turn the 15+ registrations in one file into 429s.
process.env.RATE_LIMITS_OFF = 'true';

jest.mock('../../src/services/emailService', () => require('../mocks/emailService'));
jest.mock('../../src/services/s3Service', () => require('../mocks/s3Service'));
jest.mock('../../src/services/emailProvider', () => require('../mocks/emailProvider'));
jest.mock('../../src/realtime/socket', () => ({
  initSocket: jest.fn(),
  getIO: jest.fn(() => null),
  pingRecipients: jest.fn(),
}));

// Controllers log handled errors with console.error — keep test output clean
// while still letting a test assert on it via jest.spyOn if needed.
// Set TEST_LOGS=1 to see server-side logs while debugging a failing test.
if (!process.env.TEST_LOGS) {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
}

const INDEXED = '__test_indexed';

/**
 * Builds one model's declared indexes with a single command. syncIndexes() sends one command per index, which adds up
 * to minutes on macOS. Anything the shortcut can't handle falls back to syncIndexes(), which also gives the clear error.
 */
async function buildIndexes(m: mongoose.Model<any>): Promise<void> {
  if (m.baseModelName) { await m.syncIndexes(); return; } // discriminators share their parent's collection
  await m.createCollection();
  const specs = new Map<string, any>();
  for (const [key, options] of m.schema.indexes()) specs.set(JSON.stringify([key, options]), { ...(options as object), key });
  if (!specs.size) return;
  try { await m.collection.createIndexes([...specs.values()]); } catch { await m.syncIndexes(); }
}

/** Background jobs (services/jobQueueService.ts) can outlive the test that started them: let them finish first. */
async function settleJobs(): Promise<void> {
  const JobRun = mongoose.models.JobRun;
  if (!JobRun) return;
  for (let i = 0; i < 100 && (await JobRun.exists({ status: { $in: ['QUEUED', 'PROCESSING'] } })); i++) await new Promise((r) => setTimeout(r, 50));
}

beforeAll(async () => {
  const base = process.env.__TEST_MONGO_BASE_URI;
  if (!base) throw new Error('globalSetup did not provide a MongoDB URI');
  // One database per worker per run. Building the ~160 models' indexes is by
  // far the slowest part of setup (tens of seconds on macOS with a replica
  // set), so it happens once per worker instead of once per file.
  const run = process.env.__TEST_RUN_ID || crypto.randomBytes(4).toString('hex');
  const dbName = `kf_test_${run}_${process.env.JEST_WORKER_ID || '1'}`;
  const t0 = Date.now();
  // mongodb driver ≥7.7 loads `os` with a dynamic import(), which Jest's VM
  // sandbox can't execute — the handshake then lacks client metadata and the
  // server rejects it. Hand the driver the adapter directly.
  // autoIndex off: Mongoose would otherwise build every index in the background
  // at connect time, doubling the work done by buildIndexes() below.
  await mongoose.connect(base, { dbName, autoIndex: false, runtimeAdapters: { os } } as any);
  if (process.env.TEST_LOGS) process.stdout.write(`[setup] connected to ${dbName} in ${Date.now() - t0}ms\n`);
  // Build declared indexes (unique constraints etc.) so duplicate-key
  // behaviour matches production — only for models this worker hasn't indexed yet.
  const marker = mongoose.connection.db!.collection<{ _id: string }>(INDEXED);
  const done = new Set((await marker.find().toArray()).map((d) => d._id));
  const todo = Object.values(mongoose.models).filter((m) => !done.has(m.modelName));
  await Promise.all(todo.map(buildIndexes));
  if (todo.length) await marker.insertMany(todo.map((m) => ({ _id: m.modelName })), { ordered: false }).catch(() => undefined);
  if (process.env.TEST_LOGS) process.stdout.write(`[setup] ${todo.length} of ${Object.keys(mongoose.models).length} models indexed in ${Date.now() - t0}ms\n`);
}, 900_000); // the first file on a worker builds all indexes: measured at about 7 min on macOS with 6 workers

beforeEach(async () => {
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.filter((c) => c.collectionName !== INDEXED).map((c) => c.deleteMany({})));
  const { seedModules } = await import('../../src/config/modules');
  await seedModules();
  require('../mocks/emailService').resetOutbox();
  require('../mocks/s3Service').resetBucket();
  require('../mocks/emailProvider').resetSentMail();
});

afterAll(async () => {
  await settleJobs();
  // The database is kept for the next file on this worker; globalTeardown
  // stops the in-memory server (or drops the run's databases on TEST_MONGO_URI).
  await mongoose.disconnect();
});
