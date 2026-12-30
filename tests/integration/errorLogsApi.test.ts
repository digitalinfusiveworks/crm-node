/**
 * Super-admin error-log API: list filters, detail, grouped summary, resolve,
 * and that only a super admin can reach it.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createOwner, createSuperAdmin, missingId } from '../helpers/factories';
import ErrorLog from '../../src/models/ErrorLog';

const row = (o: Record<string, any> = {}) => ({
  source: 'http', level: 'error', statusCode: 500, method: 'POST', path: '/api/leads/import', route: '/api/leads/import',
  message: 'db exploded', fingerprint: 'fp-a', workspaceId: 'ws1', userId: 'u1', stack: 'Error: db exploded\n at x', body: { a: 1 }, ...o,
});

beforeEach(async () => { await ErrorLog.deleteMany({}); });

describe('error logs API', () => {
  it('TC-ERRLOG-010 @smoke rejects anonymous and non-super-admin callers', async () => {
    expectStatus(await api().get('/api/superadmin/error-logs'), 401);
    const owner = await createOwner();
    expectStatus(await as(owner.token).get('/api/superadmin/error-logs'), 403);
  });

  it('TC-ERRLOG-011 @smoke lists newest first without heavy fields, and filters', async () => {
    const sa = await createSuperAdmin();
    await ErrorLog.insertMany([
      row({ createdAt: new Date('2026-11-01') }),
      row({ statusCode: 502, route: '/api/other', fingerprint: 'fp-b', createdAt: new Date('2026-11-02') }),
      row({ source: 'job', jobName: 'autoCheckout', fingerprint: 'fp-c', createdAt: new Date('2026-11-03') }),
    ]);
    const all = await as(sa.token).get('/api/superadmin/error-logs');
    expectStatus(all, 200);
    expect(all.body.total).toBe(3);
    expect(all.body.items[0].jobName).toBe('autoCheckout');
    expect(all.body.items[0].stack).toBeUndefined();
    expect(all.body.items[0].body).toBeUndefined();

    const f = await as(sa.token).get('/api/superadmin/error-logs?statusCode=502');
    expect(f.body.items.map((i: any) => i.fingerprint)).toEqual(['fp-b']);
    const s = await as(sa.token).get('/api/superadmin/error-logs?source=job');
    expect(s.body.total).toBe(1);
    const d = await as(sa.token).get('/api/superadmin/error-logs?from=2026-11-02&to=2026-11-02T23:59:59Z');
    expect(d.body.total).toBe(1);
  });

  it('TC-ERRLOG-012 @regression validates filters', async () => {
    const sa = await createSuperAdmin();
    for (const q of ['statusCode=404', 'source=x', 'resolved=maybe', 'from=notadate']) {
      expectStatus(await as(sa.token).get(`/api/superadmin/error-logs?${q}`), 400);
    }
  });

  it('TC-ERRLOG-013 @regression detail returns the full row; bad / unknown id', async () => {
    const sa = await createSuperAdmin();
    const [r] = await ErrorLog.insertMany([row()]);
    const res = await as(sa.token).get(`/api/superadmin/error-logs/${r._id}`);
    expectStatus(res, 200);
    expect(res.body.stack).toContain('db exploded');
    expectStatus(await as(sa.token).get('/api/superadmin/error-logs/nope'), 400);
    expectStatus(await as(sa.token).get(`/api/superadmin/error-logs/${missingId()}`), 404);
  });

  it('TC-ERRLOG-014 @smoke summary groups by fingerprint and counts affected workspaces', async () => {
    const sa = await createSuperAdmin();
    await ErrorLog.insertMany([row(), row({ workspaceId: 'ws2' }), row({ workspaceId: 'ws2' }), row({ fingerprint: 'fp-b', route: '/api/other' })]);
    await ErrorLog.insertMany([row({ fingerprint: 'old', createdAt: new Date('2020-01-01') })]);
    const res = await as(sa.token).get('/api/superadmin/error-logs/summary');
    expectStatus(res, 200);
    expect(res.body.total).toBe(4); // the 2020 row is outside the default 24h window
    expect(res.body.groups[0]).toMatchObject({ fingerprint: 'fp-a', count: 3, affectedWorkspaces: 2, route: '/api/leads/import' });
    expect(res.body.byStatus).toEqual([{ statusCode: 500, count: 4 }]);
  });

  it('TC-ERRLOG-015 @regression resolve one, resolve by fingerprint, and un-resolve', async () => {
    const sa = await createSuperAdmin();
    const [a, b, c] = await ErrorLog.insertMany([row(), row(), row({ fingerprint: 'fp-b' })]);
    let res = await as(sa.token).patch(`/api/superadmin/error-logs/${a._id}/resolve`).send({});
    expect(res.body).toEqual({ updated: 1, resolved: true });
    res = await as(sa.token).patch(`/api/superadmin/error-logs/${b._id}/resolve`).send({ allWithSameFingerprint: true });
    expect(res.body.updated).toBe(1); // a was already resolved
    expect(await ErrorLog.countDocuments({ resolved: true })).toBe(2);
    expect((await ErrorLog.findById(c._id))!.resolved).toBe(false);

    const unresolved = await as(sa.token).get('/api/superadmin/error-logs?resolved=false');
    expect(unresolved.body.total).toBe(1);
    res = await as(sa.token).patch(`/api/superadmin/error-logs/${a._id}/resolve`).send({ resolved: false });
    expect(res.body).toEqual({ updated: 1, resolved: false });
    expectStatus(await as(sa.token).patch(`/api/superadmin/error-logs/${a._id}/resolve`).send({ resolved: 'yes' }), 400);
  });
});
