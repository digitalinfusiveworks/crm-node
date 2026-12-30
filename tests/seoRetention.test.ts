import { test, describe, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import SeoAuditRun from '../src/models/SeoAuditRun';
import SeoCheckResult from '../src/models/SeoCheckResult';
import * as s3 from '../src/services/s3Service';
import SeoIssue from '../src/models/SeoIssue';
import { listAudits } from '../src/controllers/seoPages';
import { purgeOldRunDetails, keepDetailedRuns, detailsRemovedMessage, DEFAULT_KEEP_DETAILED_RUNS } from '../src/services/seo/retention';

/** No database, no S3: the model and storage calls are replaced so the test sees exactly what the code asks for. */
function fakeDb(oldRuns: Array<{ _id: string; report?: { key: string } }>, leftover: Array<{ _id: string; report: { key: string } }> = [], failKeys: string[] = []) {
  const calls: any = { find: null, sort: null, skip: null, deleteMany: null, updateMany: [] as any[], s3Deleted: [] as string[] };
  mock.method(SeoAuditRun as any, 'find', (filter: any) => {
    const isLeftover = !!filter['report.key'];
    if (!isLeftover) calls.find = filter;
    const chain: any = {
      sort: (s: any) => { calls.sort = s; return chain; },
      skip: (n: number) => { calls.skip = n; return chain; },
      select: () => chain,
      lean: async () => (isLeftover ? leftover : oldRuns),
    };
    return chain;
  });
  mock.method(SeoCheckResult as any, 'deleteMany', async (f: any) => { calls.deleteMany = f; return { deletedCount: oldRuns.length * 43 }; });
  mock.method(SeoAuditRun as any, 'updateMany', async (f: any, u: any) => { calls.updateMany.push({ f, u }); return { modifiedCount: 1 }; });
  mock.method(s3 as any, 'deleteObject', async (key: string) => { if (failKeys.includes(key)) throw new Error('S3 down'); calls.s3Deleted.push(key); });
  return calls;
}

describe('SEO audit retention: only the newest audits of a page keep their check rows', () => {
  afterEach(() => { mock.restoreAll(); delete process.env.SEO_KEEP_DETAILED_RUNS; });

  test('the default is the last 5 audits, and the env var can change it within 1-100', () => {
    assert.equal(DEFAULT_KEEP_DETAILED_RUNS, 5);
    assert.equal(keepDetailedRuns(), 5);
    process.env.SEO_KEEP_DETAILED_RUNS = '10'; assert.equal(keepDetailedRuns(), 10);
    for (const bad of ['0', '101', '-3', 'abc', '2.5', '']) { process.env.SEO_KEEP_DETAILED_RUNS = bad; assert.equal(keepDetailedRuns(), 5, `"${bad}" falls back to 5`); }
  });

  test('it skips the newest 5 completed audits of the page and removes the rest, rows, S3 reports and mark', async () => {
    const calls = fakeDb([{ _id: 'r6', report: { key: 'k/r6.json' } }, { _id: 'r7', report: { key: 'k/r7.json' } }]);
    const out = await purgeOldRunDetails('page1');
    assert.deepEqual(calls.find, { publicPageId: 'page1', status: 'completed', detailsPurgedAt: { $exists: false } }, 'only completed, not-yet-purged audits of this page');
    assert.deepEqual(calls.sort, { createdAt: -1, _id: -1 }, 'newest first');
    assert.equal(calls.skip, 5, 'the newest 5 are kept');
    assert.deepEqual(calls.s3Deleted, ['k/r6.json', 'k/r7.json'], 'the stored report files of exactly the older audits are deleted from S3');
    assert.deepEqual(calls.deleteMany, { auditRunId: { $in: ['r6', 'r7'] } }, 'check rows of exactly the older audits are deleted');
    assert.deepEqual(calls.updateMany[0].f, { _id: { $in: ['r6', 'r7'] } });
    assert.ok(calls.updateMany[0].u.$set.detailsPurgedAt instanceof Date, 'the runs are marked so the screen can say "details removed"');
    assert.deepEqual(calls.updateMany[1], { f: { _id: { $in: ['r6', 'r7'] } }, u: { $unset: { report: '' } } }, 'the report pointer is cleared once the file is gone');
    assert.deepEqual(out, { runs: 2, rows: 86, reports: 2 });
  });

  test('with 5 or fewer audits nothing is deleted and nothing is written', async () => {
    const calls = fakeDb([]);
    assert.deepEqual(await purgeOldRunDetails('page1'), { runs: 0, rows: 0, reports: 0 });
    assert.equal(calls.deleteMany, null);
    assert.equal(calls.updateMany.length, 0);
    assert.equal(calls.s3Deleted.length, 0);
  });

  test('an old audit that never had a report file (made before S3 storage) is purged without touching S3', async () => {
    const calls = fakeDb([{ _id: 'old' }]);
    const out = await purgeOldRunDetails('page1');
    assert.equal(calls.s3Deleted.length, 0);
    assert.deepEqual(calls.deleteMany, { auditRunId: { $in: ['old'] } });
    assert.deepEqual(out, { runs: 1, rows: 43, reports: 0 });
  });

  test('if S3 cannot delete a file the database rows are still removed, the pointer is kept, and a later pass retries', async () => {
    const down = fakeDb([{ _id: 'r6', report: { key: 'k/r6.json' } }], [], ['k/r6.json']);
    const out = await purgeOldRunDetails('page1');
    assert.deepEqual(down.deleteMany, { auditRunId: { $in: ['r6'] } }, 'the rows (the real storage cost) are removed anyway');
    assert.equal(down.updateMany.length, 1, 'only the purged mark is written; the report pointer stays so the file is not forgotten');
    assert.deepEqual(out, { runs: 1, rows: 43, reports: 0 });
    mock.restoreAll();
    const retry = fakeDb([], [{ _id: 'r6', report: { key: 'k/r6.json' } }]);
    const again = await purgeOldRunDetails('page1');
    assert.deepEqual(retry.s3Deleted, ['k/r6.json'], 'the leftover file is deleted on the next pass');
    assert.deepEqual(retry.updateMany[0].u, { $unset: { report: '' } });
    assert.deepEqual(again, { runs: 0, rows: 0, reports: 1 });
  });

  test('a different keep count is honoured', async () => {
    const calls = fakeDb([{ _id: 'old' }]);
    await purgeOldRunDetails('page1', 3);
    assert.equal(calls.skip, 3);
  });

  test('the message people see says how many audits are kept and that the score stays', () => {
    const m = detailsRemovedMessage(5);
    assert.match(m, /last 5 audits/); assert.match(m, /score and summary/);
  });
});

describe('SEO audit history list: only audits that still have their report are shown', () => {
  afterEach(() => mock.restoreAll());
  test('removed audits and older failed attempts are left out of the list', async () => {
    const seen: any = {};
    const oldest = new Date('2026-12-12T11:00:00Z');
    mock.method(SeoAuditRun as any, 'findOne', (f: any) => { seen.findOne = f; const c: any = { sort: () => c, select: () => c, lean: async () => ({ createdAt: oldest }) }; return c; });
    mock.method(SeoAuditRun as any, 'countDocuments', async (f: any) => { seen.count = f; return 5; });
    mock.method(SeoAuditRun as any, 'find', (f: any) => { seen.find = f; const c: any = { sort: () => c, skip: () => c, limit: () => c, select: () => c, lean: async () => [] }; return c; });
    mock.method(SeoIssue as any, 'countDocuments', async () => 0);
    const out: any = {};
    await listAudits({ params: { pageId: '6b1825686ede166580ab7b9c' }, query: {} } as any, { json: (b: any) => { out.body = b; }, status() { return this; } } as any, (() => {}) as any);
    assert.deepEqual(seen.findOne.detailsPurgedAt, { $exists: false }, 'looks for the oldest audit that still has its report');
    assert.equal(seen.findOne.status, 'completed');
    assert.deepEqual(seen.find.detailsPurgedAt, { $exists: false }, 'removed audits are not listed');
    assert.deepEqual(seen.find.createdAt, { $gte: oldest }, 'failed or cancelled attempts older than the oldest kept audit are not listed');
    assert.equal(seen.count.createdAt.$gte, oldest);
    assert.equal(out.body.total, 5);
  });
});
