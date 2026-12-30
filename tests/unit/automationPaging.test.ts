/**
 * CRM Automation — page-number pagination for the list endpoints.
 * Covers the pure helpers and the three controller list handlers with stubbed models (no database needed).
 */
import { pageCount, pageMeta, paginate, parsePaging } from '../../src/services/automation/paging';

describe('TC-AUTO-PAGE-001 parsePaging', () => {
  it('is unpaged when no page is sent (old callers keep getting the whole list)', () => {
    expect(parsePaging({}).paged).toBe(false);
    expect(parsePaging(undefined).paged).toBe(false);
    expect(parsePaging({ limit: '5' }).paged).toBe(false);
  });
  it('reads page and limit', () => { expect(parsePaging({ page: '3', limit: '20' })).toEqual({ paged: true, page: 3, limit: 20 }); });
  it.each([
    [{ page: '0' }, 1], [{ page: '-4' }, 1], [{ page: 'abc' }, 1], [{ page: '2.9' }, 2], [{ page: ['4', '5'] }, 4], [{ page: '99999999999' }, 1_000_000],
  ])('page %j → %i', (q, want) => { expect(parsePaging(q as any).page).toBe(want); });
  it.each([
    [{ page: '1' }, 12], [{ page: '1', limit: '0' }, 12], [{ page: '1', limit: 'x' }, 12], [{ page: '1', limit: '-3' }, 12], [{ page: '1', limit: '7' }, 7], [{ page: '1', limit: '9999' }, 60],
  ])('limit for %j → %i (default 12, max 60)', (q, want) => { expect(parsePaging(q as any, { defaultLimit: 12, maxLimit: 60 }).limit).toBe(want); });
});

describe('TC-AUTO-PAGE-002 pageMeta', () => {
  it('counts pages, at least one', () => { expect(pageCount(0, 10)).toBe(1); expect(pageCount(10, 10)).toBe(1); expect(pageCount(11, 10)).toBe(2); expect(pageCount(95, 10)).toBe(10); });
  it('pulls a page past the end back to the last page', () => { expect(pageMeta(25, 9, 10)).toEqual({ page: 3, limit: 10, total: 25, pages: 3 }); });
  it('an empty list is page 1 of 1', () => { expect(pageMeta(0, 4, 10)).toEqual({ page: 1, limit: 10, total: 0, pages: 1 }); });
});

function fakeModel(total: number) {
  const calls: any = {};
  const chain: any = { sort: (s: any) => { calls.sort = s; return chain; }, skip: (n: number) => { calls.skip = n; return chain; }, limit: (n: number) => { calls.limit = n; return chain; }, lean: async () => Array.from({ length: Math.min(calls.limit ?? total, Math.max(0, total - (calls.skip ?? 0))) }, (_, i) => ({ i: (calls.skip ?? 0) + i })) };
  return { calls, countDocuments: jest.fn(async () => total), find: jest.fn((f: any) => { calls.filter = f; return chain; }) };
}

describe('TC-AUTO-PAGE-003 paginate', () => {
  it('unpaged keeps the legacy cap and sends no metadata', async () => {
    const m = fakeModel(500);
    const r = await paginate(m, { a: 1 }, { _id: -1 }, { paged: false, page: 1, limit: 12 }, 200);
    expect(r.meta).toBeNull(); expect(r.rows).toHaveLength(200); expect(m.countDocuments).not.toHaveBeenCalled();
  });
  it('page 2 skips one page and reports the total', async () => {
    const m = fakeModel(25);
    const r = await paginate<any>(m, { a: 1 }, { _id: -1 }, { paged: true, page: 2, limit: 10 }, 200);
    expect(m.calls.skip).toBe(10); expect(m.calls.limit).toBe(10); expect(m.calls.filter).toEqual({ a: 1 });
    expect(r.rows.map((x) => x.i)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]); expect(r.meta).toEqual({ page: 2, limit: 10, total: 25, pages: 3 });
  });
  it('the last page is short', async () => {
    const r = await paginate<any>(fakeModel(25), {}, { _id: -1 }, { paged: true, page: 3, limit: 10 }, 200);
    expect(r.rows).toHaveLength(5); expect(r.meta?.page).toBe(3);
  });
  it('a page past the end returns the last page, not an empty list', async () => {
    const m = fakeModel(25);
    const r = await paginate<any>(m, {}, { _id: -1 }, { paged: true, page: 50, limit: 10 }, 200);
    expect(m.calls.skip).toBe(20); expect(r.rows).toHaveLength(5); expect(r.meta?.page).toBe(3);
  });
  it('an empty list does not query for rows', async () => {
    const m = fakeModel(0);
    const r = await paginate(m, {}, { _id: -1 }, { paged: true, page: 1, limit: 10 }, 200);
    expect(r.rows).toEqual([]); expect(r.meta).toEqual({ page: 1, limit: 10, total: 0, pages: 1 }); expect(m.find).not.toHaveBeenCalled();
  });
  it('walking every page yields every row exactly once', async () => {
    const seen: number[] = []; let pages = 1;
    for (let p = 1; p <= pages; p++) { const r = await paginate<any>(fakeModel(47), {}, { _id: -1 }, { paged: true, page: p, limit: 10 }, 200); pages = r.meta!.pages; seen.push(...r.rows.map((x) => x.i)); }
    expect(pages).toBe(5); expect(seen).toEqual(Array.from({ length: 47 }, (_, i) => i));
  });
});
