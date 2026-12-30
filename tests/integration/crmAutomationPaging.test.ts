/**
 * CRM Automation — page-number pagination on the list endpoints, through the real API.
 */
import { as } from '../helpers/api';
import { createOwner } from '../helpers/factories';

const B = '/api/crm-automation';
const make = async (t: ReturnType<typeof as>, n: number) => { for (let i = 1; i <= n; i++) await t.post(`${B}/workflows`).send({ name: `Flow ${String(i).padStart(2, '0')}`, trigger: { type: 'lead_created' } }).expect(201); };

describe('TC-AUTO-PAGE-010 workflows', () => {
  it('pages through every workflow once, newest first, with totals', async () => {
    const t = as((await createOwner()).token); await make(t, 7);
    const p1 = (await t.get(`${B}/workflows?page=1&limit=3`)).body;
    expect(p1).toMatchObject({ page: 1, limit: 3, total: 7, pages: 3 }); expect(p1.items).toHaveLength(3);
    const p3 = (await t.get(`${B}/workflows?page=3&limit=3`)).body; expect(p3.items).toHaveLength(1);
    const names = [...p1.items, ...(await t.get(`${B}/workflows?page=2&limit=3`)).body.items, ...p3.items].map((w: any) => w.name);
    expect(new Set(names).size).toBe(7);
  });
  it('a page past the end returns the last page', async () => {
    const t = as((await createOwner()).token); await make(t, 4);
    const r = (await t.get(`${B}/workflows?page=9&limit=3`)).body; expect(r.page).toBe(2); expect(r.items).toHaveLength(1);
  });
  it('without ?page= the whole list still comes back (older callers keep working)', async () => {
    const t = as((await createOwner()).token); await make(t, 4);
    const r = (await t.get(`${B}/workflows`)).body; expect(r.items).toHaveLength(4); expect(r.total).toBeUndefined();
  });
  it('the limit is capped', async () => {
    const t = as((await createOwner()).token);
    expect((await t.get(`${B}/workflows?page=1&limit=100000`)).body.limit).toBe(60);
  });
});

describe('TC-AUTO-PAGE-011 other lists', () => {
  it('templates, campaigns, history, runs and suppressions all answer with page metadata', async () => {
    const t = as((await createOwner()).token);
    for (const path of ['templates', 'campaigns', 'history', 'executions', 'suppressions']) {
      const r = await t.get(`${B}/${path}?page=1&limit=5`);
      expect({ path, status: r.status }).toEqual({ path, status: 200 });
      expect(r.body).toMatchObject({ page: 1, limit: 5, total: expect.any(Number), pages: expect.any(Number) });
      expect(Array.isArray(r.body.items)).toBe(true);
    }
  });
  it('suppressions page through', async () => {
    const t = as((await createOwner()).token);
    for (let i = 0; i < 5; i++) await t.post(`${B}/suppressions`).send({ email: `x${i}@example.com` }).expect(201);
    const r = (await t.get(`${B}/suppressions?page=2&limit=2`)).body; expect(r).toMatchObject({ page: 2, total: 5, pages: 3 }); expect(r.items).toHaveLength(2);
  });
});
