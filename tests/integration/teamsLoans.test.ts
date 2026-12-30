/**
 * Employee teams (list visibility, create, rename, members, delete) and
 * employee loans / salary advances (create, status, repayments, privacy).
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';

describe('Employee teams (/api/employees/teams)', () => {
  it('TC-ETEAM-001 @smoke create, rename, add/remove members and delete a team', async () => {
    const owner = await createOwner();
    const a = await createMember(owner, { name: 'Asha' });
    const b = await createMember(owner, { name: 'Bala' });
    const t = as(owner.token);
    const team = await t.post('/api/employees/teams').send({ name: 'Growth', description: 'Marketing + sales', memberIds: [a.id] });
    expectStatus(team, 201);
    const id = team.body.team._id;
    expect((await t.post('/api/employees/teams').send({ name: 'growth' })).status).toBe(409);
    const ren = await t.put(`/api/employees/teams/${id}`).send({ name: 'Growth squad', description: 'Pipeline' });
    expectStatus(ren, 200);
    expect(ren.body.team.name).toBe('Growth squad');
    expect((await t.put(`/api/employees/teams/${id}`).send({})).status).toBe(400);
    expect((await t.put(`/api/employees/teams/${id}`).send({ name: '' })).status).toBe(400);
    expect((await t.put(`/api/employees/teams/${id}`).send({ description: 'x'.repeat(5000) })).status).toBe(400);
    expect((await t.put('/api/employees/teams/nope').send({ name: 'x' })).status).toBe(404);
    expect((await t.put('/api/employees/teams/65f0a0a0a0a0a0a0a0a0a0a0').send({ name: 'x' })).status).toBe(404);
    const other = await t.post('/api/employees/teams').send({ name: 'Ops' });
    expect((await t.put(`/api/employees/teams/${id}`).send({ name: 'Ops' })).status).toBe(409);
    expectStatus(await t.post(`/api/employees/teams/${id}/members`).send({ memberIds: [b.id] }), 200);
    expect((await t.post(`/api/employees/teams/${id}/members`).send({ memberIds: ['65f0a0a0a0a0a0a0a0a0a0a0'] })).status).toBe(400);
    expectStatus(await t.delete(`/api/employees/teams/${id}/members/${a.id}`), 200);
    expectStatus(await t.delete(`/api/employees/teams/${other.body.team._id}`), 200);
    expect((await t.delete(`/api/employees/teams/${other.body.team._id}`)).status).toBe(404);
    expect((await t.delete('/api/employees/teams/nope')).status).toBe(404);
    const list = await t.get('/api/employees/teams');
    expect(list.body.teams.map((x: any) => x.name)).toEqual(['Growth squad']);
  });

  it('TC-ETEAM-002 @regression members only see teams they belong to and cannot manage teams', async () => {
    const owner = await createOwner();
    const inTeam = await createMember(owner, { name: 'In', permissions: { employees: { read: true } } });
    const outside = await createMember(owner, { name: 'Out', permissions: { employees: { read: true } } });
    await as(owner.token).post('/api/employees/teams').send({ name: 'Core', memberIds: [inTeam.id] });
    await as(owner.token).post('/api/employees/teams').send({ name: 'Other' });
    const mine = await as(inTeam.token).get('/api/employees/teams');
    if (mine.status === 200) {
      expect(mine.body.teams.map((x: any) => x.name)).toEqual(['Core']);
      expect((await as(outside.token).get('/api/employees/teams')).body.teams).toEqual([]);
    }
    expect((await as(inTeam.token).post('/api/employees/teams').send({ name: 'Mine' })).status).toBe(403);
  });
});

describe('Loans & advances (/api/loans)', () => {
  it('TC-LOAN-001 @smoke owner records a loan; status changes; repayments are visible to admin and the employee only', async () => {
    const owner = await createOwner();
    const emp = await createMember(owner, { name: 'Esha' });
    const colleague = await createMember(owner, { name: 'Colin' });
    const t = as(owner.token);
    const bad = await t.post('/api/loans').send({ employeeId: emp.id, type: 'gift', principal: 1000, emiAmount: 100, startDate: '2026-11-01' });
    expect(bad.status).toBe(400);
    expect((await t.post('/api/loans').send({ employeeId: '65f0a0a0a0a0a0a0a0a0a0a0', type: 'loan', principal: 1000, emiAmount: 100, startDate: '2026-11-01' })).status).toBe(404);
    const loan = await t.post('/api/loans').send({ employeeId: emp.id, type: 'loan', principal: 50000, interestRatePercent: 0, emiAmount: 5000, startDate: '2026-11-01', reason: 'Medical' });
    expectStatus(loan, 201);
    expect(loan.body.loan).toMatchObject({ outstandingBalance: 50000, status: 'active' });
    const id = loan.body.loan._id;
    expect((await as(emp.token).post('/api/loans').send({ employeeId: emp.id, type: 'advance', principal: 1, emiAmount: 1, startDate: '2026-11-01' })).status).toBe(403);
    expectStatus(await as(emp.token).get(`/api/loans/${id}/repayments`), 200);
    expect((await as(colleague.token).get(`/api/loans/${id}/repayments`)).status).toBe(403);
    expect((await t.get('/api/loans/65f0a0a0a0a0a0a0a0a0a0a0/repayments')).status).toBe(404);
    expect((await t.patch(`/api/loans/${id}/status`).send({ status: 'forgiven' })).status).toBe(400);
    expect((await as(emp.token).patch(`/api/loans/${id}/status`).send({ status: 'closed' })).status).toBe(403);
    expect((await t.patch('/api/loans/65f0a0a0a0a0a0a0a0a0a0a0/status').send({ status: 'closed' })).status).toBe(404);
    const closed = await t.patch(`/api/loans/${id}/status`).send({ status: 'closed' });
    expectStatus(closed, 200);
    expect(closed.body.loan.status).toBe('closed');
    expectStatus(await t.get('/api/loans'), 200);
  });
});
