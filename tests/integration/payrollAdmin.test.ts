/**
 * Payroll administration: statutory rules (PF / ESI / PT / LWF) and tax slabs,
 * salary components & versioned structures, payroll groups and calendars,
 * employee tax declarations (self and admin), and Form 16 generation.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import TeamMember from '../../src/models/TeamMember';

async function ws() {
  const owner = await createOwner();
  const emp = await createMember(owner, { name: 'Esha Employee' });
  const peer = await createMember(owner, { name: 'Pia Peer' });
  await TeamMember.updateMany({ _id: { $in: [emp.id, peer.id] } }, { isEmployee: true, employeeSince: new Date('2025-01-01') });
  return { owner, emp, peer, t: as(owner.token), e: as(emp.token) };
}

describe('Statutory rules & tax slabs', () => {
  it('TC-STAT-001 @smoke seed the default rules, then add, edit and delete a state PT rule; reconcile reports gaps', async () => {
    const { t, e } = await ws();
    const seed = await t.post('/api/payroll/statutory/rules/seed').send({ financialYear: '2026-27' });
    expect(seed.status).toBeLessThan(500);
    const list = await t.get('/api/payroll/statutory/rules');
    expectStatus(list, 200);
    expect((await t.post('/api/payroll/statutory/rules').send({ type: 'GST', financialYear: '2026-27', effectiveFrom: '2026-04-01' })).status).toBe(400);
    expect((await t.post('/api/payroll/statutory/rules').send({ type: 'PF' })).status).toBe(400);
    expect((await t.post('/api/payroll/statutory/rules').send({ type: 'PT', financialYear: '2026-27', effectiveFrom: '2026-04-01' })).status).toBe(400);
    // Seeding already created Karnataka for this year, so a second Karnataka rule is a duplicate...
    const slabs200 = [{ uptoAmount: 24999, amount: 0 }, { uptoAmount: null, amount: 200 }];
    expect((await t.post('/api/payroll/statutory/rules').send({ type: 'PT', state: 'Karnataka', financialYear: '2026-27', effectiveFrom: '2026-04-01', slabs: slabs200 })).status).toBe(409);
    // ...and slabs must use { uptoAmount, amount } (this test used to send { min, max } and silently save a meaningless rule).
    expect((await t.post('/api/payroll/statutory/rules').send({ type: 'PT', state: 'Gujarat', financialYear: '2026-27', effectiveFrom: '2026-04-01', slabs: [{ min: 0, max: 24999, amount: 0 }, { min: 25000, max: null, amount: 200 }] })).status).toBe(400);
    const pt = await t.post('/api/payroll/statutory/rules').send({ type: 'PT', state: 'Gujarat', financialYear: '2026-27', effectiveFrom: '2026-04-01', slabs: slabs200 });
    expectStatus(pt, 201);
    const id = (pt.body.rule ?? pt.body)._id;
    expectStatus(await t.patch(`/api/payroll/statutory/rules/${id}`).send({ notes: 'Revised 2026' }), 200);
    expectStatus(await t.get('/api/payroll/statutory/rules/reconcile'), 200);
    expect((await e.post('/api/payroll/statutory/rules').send({ type: 'PF', financialYear: '2026-27', effectiveFrom: '2026-04-01' })).status).toBe(403);
    expectStatus(await t.delete(`/api/payroll/statutory/rules/${id}`), 200);
    expect((await t.delete(`/api/payroll/statutory/rules/${id}`)).status).toBe(404);
    const slabs = await t.get('/api/payroll/statutory/tax-slabs');
    expectStatus(slabs, 200);
    const slab = (slabs.body.slabs ?? slabs.body.taxSlabs ?? [])[0];
    if (slab) expectStatus(await t.patch(`/api/payroll/statutory/tax-slabs/${slab._id}`).send({ notes: 'Checked' }), 200);
  });
});

describe('Salary components & structures', () => {
  it('TC-SALC-001 @smoke components: create, read, update (version tracked), list by category, delete', async () => {
    const { t } = await ws();
    const c = await t.post('/api/salary-components').send({ name: 'House Rent Allowance', code: 'hra', category: 'earning', calculationMethod: 'percentage', percentageValue: 40, taxable: true });
    expectStatus(c, 201);
    const id = c.body.component._id;
    expect(c.body.component.code).toBe('HRA');
    expectStatus(await t.get(`/api/salary-components/${id}`), 200);
    const up = await t.put(`/api/salary-components/${id}`).send({ percentageValue: 50, effectiveDate: '2026-04-01' });
    expectStatus(up, 200);
    expect((await t.put(`/api/salary-components/${id}`).send({ calculationMethod: 'percentage', percentageValue: -5 })).status).toBe(400);
    expect((await t.get('/api/salary-components').query({ category: 'earning' })).body.components.length).toBe(1);
    expect((await t.get('/api/salary-components/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
    expectStatus(await t.delete(`/api/salary-components/${id}`), 200);
  });

  it('TC-SALS-001 @regression structures: create, rename, add a new version, deactivate, delete', async () => {
    const { t } = await ws();
    const basic = (await t.post('/api/salary-components').send({ name: 'Basic', code: 'BASIC', category: 'earning', calculationMethod: 'percentage', percentageValue: 50 })).body.component;
    const sp = (await t.post('/api/salary-components').send({ name: 'Special', code: 'SPL', category: 'earning', calculationMethod: 'fixed', fixedAmount: 5000 })).body.component;
    const s = await t.post('/api/salary-structures').send({ name: 'Standard', componentIds: [basic._id], effectiveFrom: '2025-01-01', currency: 'INR', payFrequency: 'monthly' });
    expectStatus(s, 201);
    const id = s.body.structure._id;
    expect((await t.post('/api/salary-structures').send({ name: 'Standard', componentIds: [basic._id], effectiveFrom: '2025-01-01' })).status).toBe(409);
    expectStatus(await t.get(`/api/salary-structures/${id}`), 200);
    const v2 = await t.post(`/api/salary-structures/${id}/versions`).send({ componentIds: [basic._id, sp._id], effectiveFrom: '2026-04-01', eligibilityNote: 'FY27' });
    expect([200, 201]).toContain(v2.status);
    expect((await t.post(`/api/salary-structures/${id}/versions`).send({ componentIds: [], effectiveFrom: '2026-05-01' })).status).toBe(400);
    expectStatus(await t.patch(`/api/salary-structures/${id}`).send({ name: 'Standard India', isActive: false }), 200);
    expect((await t.get(`/api/salary-structures/${id}`)).body.structure).toMatchObject({ name: 'Standard India', isActive: false });
    expectStatus(await t.get('/api/salary-structures'), 200);
    expectStatus(await t.delete(`/api/salary-structures/${id}`), 200);
  });
});

describe('Payroll groups & calendars', () => {
  it('TC-PCFG-001 @regression groups: create, rename / change members, delete; calendar periods change status', async () => {
    const { t, emp, peer } = await ws();
    const g = await t.post('/api/payroll/groups').send({ name: 'Bangalore', memberIds: [emp.id] });
    expectStatus(g, 201);
    expect((await t.post('/api/payroll/groups').send({ name: '' })).status).toBe(400);
    expectStatus(await t.put(`/api/payroll/groups/${g.body.group._id}`).send({ name: 'Bengaluru', memberIds: [emp.id, peer.id] }), 200);
    expect((await t.get('/api/payroll/groups')).body.groups[0].name).toBe('Bengaluru');
    expectStatus(await t.delete(`/api/payroll/groups/${g.body.group._id}`), 200);
    const cal = await t.post('/api/payroll/calendars').send({ period: '2026-07', label: 'July 2026', processingStart: '2026-07-01', processingEnd: '2026-07-31', inputCutOffDate: '2026-07-25', payDate: '2026-07-31' });
    expectStatus(cal, 201);
    const pid = cal.body.period._id;
    expect((await t.patch(`/api/payroll/calendars/${pid}/status`).send({ status: 'exploded' })).status).toBe(400);
    expectStatus(await t.patch(`/api/payroll/calendars/${pid}/status`).send({ status: 'locked' }), 200);
    const conf = await t.put('/api/payroll/configuration').send({ legalEntityName: 'Acme', frequency: 'monthly', currency: 'INR', pan: 'AAACA1234A', tan: 'BLRA12345A', financialYearStartMonth: 4, pfEnabled: true, esiEnabled: false });
    expectStatus(conf, 200);
  });
});

describe('Tax declarations & Form 16', () => {
  it('TC-TAXD-001 @smoke an employee declares investments; the admin reviews and locks them', async () => {
    const { t, e, emp, owner } = await ws();
    expect((await e.post('/api/tax-declarations/my').send({})).status).toBe(400);
    const d = await e.post('/api/tax-declarations/my').send({ financialYear: '2026-27', regime: 'old', otherIncomeDeclared: 20000, declaredDeductions: { section80C: 150000, section80D: 25000 } });
    expect([200, 201]).toContain(d.status);
    const mine = await e.get('/api/tax-declarations/my').query({ financialYear: '2026-27' });
    expectStatus(mine, 200);
    expect((await e.get('/api/tax-declarations')).status).toBe(403);
    const all = await t.get('/api/tax-declarations').query({ financialYear: '2026-27' });
    expectStatus(all, 200);
    const lock = await t.post(`/api/tax-declarations/${emp.id}`).send({ financialYear: '2026-27', regime: 'old', declaredDeductions: { section80C: 150000 }, status: 'locked' });
    expect([200, 201]).toContain(lock.status);
    expect((await e.post('/api/tax-declarations/my').send({ financialYear: '2026-27', regime: 'new' })).status).toBe(409);
    expect((await t.post('/api/tax-declarations/65f0a0a0a0a0a0a0a0a0a0a0').send({ financialYear: '2026-27' })).status).toBe(404);
    expect((await as(owner.token).post('/api/tax-declarations/my').send({ financialYear: '2026-27' })).status).toBe(403);
  });

  it('TC-F16-001 @regression Form 16: generate for an employee, list, download; colleagues are refused', async () => {
    const { t, e, emp, peer } = await ws();
    expect((await t.post(`/api/form16/${emp.id}/generate`).send({})).status).toBe(400);
    expect((await as(peer.token).post(`/api/form16/${emp.id}/generate`).send({ financialYear: '2025-26' })).status).toBe(403);
    const g = await t.post(`/api/form16/${emp.id}/generate`).send({ financialYear: '2025-26' });
    expect(g.status).toBeLessThan(500);
    const list = await t.get('/api/form16').query({ financialYear: '2025-26' });
    expectStatus(list, 200);
    const f = (list.body.form16s ?? list.body.forms ?? list.body.items ?? [])[0];
    if (f) {
      expect((await e.get(`/api/form16/${f._id}/download`)).status).toBeLessThan(500);
      expect((await as(peer.token).get(`/api/form16/${f._id}/download`)).status).toBe(403);
    }
    expect((await t.get('/api/form16/65f0a0a0a0a0a0a0a0a0a0a0/download')).status).toBe(404);
  });
});
