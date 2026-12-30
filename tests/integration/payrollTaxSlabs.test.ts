/**
 * Managing income-tax (TDS) slabs by hand: create, edit, verify, delete, validate — and that an edit really changes TDS on a run.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { setupWorkspace, attend, daysOf, newRun, calculate, rows } from '../helpers/payrollPeriod';
import TaxSlab from '../../src/models/TaxSlab';
import PayrollAuditLog from '../../src/models/PayrollAuditLog';

const FY = '2026-2027';
const BASE = '/api/payroll/statutory/tax-slabs';
const SEED = '/api/payroll/statutory/rules/seed';

async function ws() {
  const owner = await createOwner();
  const member = await createMember(owner, { name: 'Plain Member' });
  return { owner, t: as(owner.token), m: as(member.token) };
}
const list = async (t: any, fy = FY) => (await t.get(BASE).query({ financialYear: fy })).body.slabs as any[];
const newSlab = (over: any = {}) => ({
  regime: 'new', financialYear: FY, effectiveFrom: '2026-04-01', standardDeduction: 75000, cessPercent: 4,
  rebateThreshold: 1200000, rebateMax: 60000, marginalRelief: true,
  slabs: [{ fromAmount: 0, toAmount: 400000, ratePercent: 0 }, { fromAmount: 400000, toAmount: 800000, ratePercent: 5 }, { fromAmount: 800000, toAmount: null, ratePercent: 10 }], ...over,
});

describe('Create', () => {
  it('TC-TAX-001 an admin can create a regime\'s slab set by hand; text from a form is stored as numbers; it starts unverified', async () => {
    const { t } = await ws();
    const res = await t.post(BASE).send(newSlab({ standardDeduction: '75000', cessPercent: '4', slabs: [{ fromAmount: '0', toAmount: '400000', ratePercent: '0' }, { fromAmount: '400000', toAmount: '', ratePercent: '5' }] }));
    expectStatus(res, 201);
    expect(res.body.slab).toMatchObject({ regime: 'new', financialYear: FY, standardDeduction: 75000, cessPercent: 4, isVerified: false, marginalRelief: true });
    expect(res.body.slab.slabs).toEqual([{ fromAmount: 0, toAmount: 400000, ratePercent: 0 }, { fromAmount: 400000, toAmount: null, ratePercent: 5 }]);
    expect(await list(t)).toHaveLength(1);
  });

  it('TC-TAX-002 invalid slab tables are refused with a plain message (gaps, overlaps, open-ended last row, bad rates, orphan rebate)', async () => {
    const { t } = await ws();
    const bad = async (over: any, re: RegExp) => { const r = await t.post(BASE).send(newSlab(over)); expect(r.status).toBe(400); expect(r.body.message).toMatch(re); };
    await bad({ regime: 'flat' }, /regime must be/i);
    await bad({ financialYear: undefined }, /financialYear/);
    await bad({ effectiveFrom: 'soon' }, /valid date/i);
    await bad({ slabs: [] }, /at least one/i);
    await bad({ slabs: [{ fromAmount: 100000, toAmount: null, ratePercent: 0 }] }, /first slab must start at 0/i);
    await bad({ slabs: [{ fromAmount: 0, toAmount: 400000, ratePercent: 0 }, { fromAmount: 500000, toAmount: null, ratePercent: 5 }] }, /no gap or overlap/i);
    await bad({ slabs: [{ fromAmount: 0, toAmount: 400000, ratePercent: 0 }, { fromAmount: 300000, toAmount: null, ratePercent: 5 }] }, /no gap or overlap/i);
    await bad({ slabs: [{ fromAmount: 0, toAmount: 400000, ratePercent: 0 }, { fromAmount: 400000, toAmount: 800000, ratePercent: 5 }] }, /last slab must have no upper limit/i);
    await bad({ slabs: [{ fromAmount: 0, toAmount: null, ratePercent: 0 }, { fromAmount: 0, toAmount: null, ratePercent: 5 }] }, /enter where it ends/i);
    await bad({ slabs: [{ fromAmount: 0, toAmount: 0, ratePercent: 0 }, { fromAmount: 0, toAmount: null, ratePercent: 5 }] }, /higher than "from"/i);
    await bad({ slabs: [{ fromAmount: 0, toAmount: null, ratePercent: 130 }] }, /between 0 and 100/i);
    await bad({ cessPercent: 150 }, /cess/i);
    await bad({ standardDeduction: -1 }, /standard deduction/i);
    await bad({ rebateThreshold: 0, rebateMax: 60000 }, /needs an income limit/i);
    expect(await list(t)).toHaveLength(0);
  });

  it('TC-TAX-003 one slab set per regime per year: a second is refused, another regime/year is fine, and a deleted one can be re-created', async () => {
    const { t } = await ws();
    const first = await t.post(BASE).send(newSlab());
    expectStatus(first, 201);
    const dup = await t.post(BASE).send(newSlab());
    expect(dup.status).toBe(409);
    expect(dup.body.message).toMatch(/already exists/i);
    expectStatus(await t.post(BASE).send(newSlab({ regime: 'old' })), 201);
    expectStatus(await t.post(BASE).send(newSlab({ financialYear: '2027-2028' })), 201);
    expectStatus(await t.delete(`${BASE}/${first.body.slab._id}`), 200);
    expectStatus(await t.post(BASE).send(newSlab()), 201);
  });
});

describe('Edit, verify and delete', () => {
  it('TC-TAX-010 editing the rows / deduction / cess / rebate works; an invalid edit is refused and changes nothing', async () => {
    const { t } = await ws();
    const id = (await t.post(BASE).send(newSlab())).body.slab._id;
    const ok = await t.patch(`${BASE}/${id}`).send({
      standardDeduction: '80000', cessPercent: 3.5, rebateThreshold: '1300000', rebateMax: '65000', marginalRelief: false,
      slabs: [{ fromAmount: 0, toAmount: '300000', ratePercent: 0 }, { fromAmount: 300000, toAmount: null, ratePercent: '7.5' }],
    });
    expectStatus(ok, 200);
    expect(ok.body.slab).toMatchObject({ standardDeduction: 80000, cessPercent: 3.5, rebateThreshold: 1300000, rebateMax: 65000, marginalRelief: false });
    expect(ok.body.slab.slabs).toEqual([{ fromAmount: 0, toAmount: 300000, ratePercent: 0 }, { fromAmount: 300000, toAmount: null, ratePercent: 7.5 }]);

    const bad = await t.patch(`${BASE}/${id}`).send({ slabs: [{ fromAmount: 0, toAmount: 300000, ratePercent: 0 }, { fromAmount: 350000, toAmount: null, ratePercent: 5 }] });
    expect(bad.status).toBe(400);
    expect((await TaxSlab.findById(id).lean())!.slabs[1].fromAmount).toBe(300000);              // unchanged
    expect((await t.patch(`${BASE}/${id}`).send({ cessPercent: 101 })).status).toBe(400);
    expect((await t.patch(`${BASE}/${id}`).send({ effectiveFrom: 'nope' })).status).toBe(400);
    expect((await t.patch(`${BASE}/${id}`).send({ effectiveFrom: '' })).status).toBe(400);
    expectStatus(await t.patch(`${BASE}/${id}`).send({ effectiveFrom: '2026-07-01', effectiveTo: '2027-03-31' }), 200);
    expect((await t.patch(`${BASE}/000000000000000000000000`).send({ cessPercent: 4 })).status).toBe(404);
  });

  it('TC-TAX-011 verification: marking verified sticks, but changing the numbers of a verified set un-verifies it (unless re-verified in the same save)', async () => {
    const { t } = await ws();
    const id = (await t.post(BASE).send(newSlab())).body.slab._id;
    expect((await t.patch(`${BASE}/${id}`).send({ isVerified: true })).body.slab.isVerified).toBe(true);
    expect((await t.patch(`${BASE}/${id}`).send({ isActive: true })).body.slab.isVerified).toBe(true);        // not a numbers change
    expect((await t.patch(`${BASE}/${id}`).send({ standardDeduction: 75000 })).body.slab.isVerified).toBe(true); // same value: not a change
    expect((await t.patch(`${BASE}/${id}`).send({ standardDeduction: 70000 })).body.slab.isVerified).toBe(false); // really changed
    expect((await t.patch(`${BASE}/${id}`).send({ isVerified: true, cessPercent: 3 })).body.slab.isVerified).toBe(true); // changed AND re-verified together
  });

  it('TC-TAX-012 delete removes a slab set from the list (and a second delete is a 404)', async () => {
    const { t } = await ws();
    const id = (await t.post(BASE).send(newSlab())).body.slab._id;
    expectStatus(await t.delete(`${BASE}/${id}`), 200);
    expect(await list(t)).toHaveLength(0);
    expect((await t.delete(`${BASE}/${id}`)).status).toBe(404);
  });

  it('TC-TAX-013 create / edit / delete are written to the payroll audit log', async () => {
    const { t, owner } = await ws();
    const id = (await t.post(BASE).send(newSlab())).body.slab._id;
    await t.patch(`${BASE}/${id}`).send({ cessPercent: 3 });
    await t.delete(`${BASE}/${id}`);
    const actions = (await PayrollAuditLog.find({ workspaceId: owner.id, entityType: 'TaxSlab', entityId: id }).sort({ _id: 1 }).lean()).map((a: any) => a.action);
    expect(actions).toEqual(['CREATE', 'UPDATE', 'DELETE']);
  });

  it('TC-TAX-014 the seeded slabs can be edited like any other', async () => {
    const { t } = await ws();
    expectStatus(await t.post(SEED).send({ financialYear: FY }), 200);
    const slabs = await list(t);
    expect(slabs).toHaveLength(2);
    const oldRegime = slabs.find((s) => s.regime === 'old');
    expectStatus(await t.patch(`${BASE}/${oldRegime._id}`).send({ standardDeduction: 55000 }), 200);
    expect((await list(t)).find((s) => s.regime === 'old').standardDeduction).toBe(55000);
  });
});

describe('Access', () => {
  it('TC-TAX-020 only the owner/Admin can change slabs, and slabs are private to a workspace', async () => {
    const a = await ws(); const b = await ws();
    const id = (await a.t.post(BASE).send(newSlab())).body.slab._id;
    expect((await a.m.post(BASE).send(newSlab({ regime: 'old' }))).status).toBe(403);
    expect((await a.m.patch(`${BASE}/${id}`).send({ cessPercent: 1 })).status).toBe(403);
    expect((await a.m.delete(`${BASE}/${id}`)).status).toBe(403);
    expect((await b.t.patch(`${BASE}/${id}`).send({ cessPercent: 1 })).status).toBe(404);
    expect((await b.t.delete(`${BASE}/${id}`)).status).toBe(404);
    expect(await list(b.t)).toHaveLength(0);
  });
});

describe('The slabs you edit are the slabs payroll uses', () => {
  it('TC-TAX-030 editing the rebate on screen changes the TDS a payroll run charges', async () => {
    const ctx = await setupWorkspace({ employees: 1 });
    const mk = async (b: any) => (await ctx.t.post('/api/salary-components').send(b)).body.component;
    const basic = await mk({ name: 'Basic CTC', code: 'BASICC', category: 'earning', calculationMethod: 'percentage', percentageValue: 50 });
    const spl = await mk({ name: 'Special', code: 'SPECIAL', category: 'earning', calculationMethod: 'balancing' });
    const st = (await ctx.t.post('/api/salary-structures').send({ name: 'CTC based', componentIds: [basic._id, spl._id], effectiveFrom: '2025-01-01' })).body.structure;
    const emp = ctx.emps[0];
    expectStatus(await ctx.t.post(`/api/employees/${emp.id}/salary`).send({ salaryStructureId: st._id, annualCTC: 1_200_000, effectiveFrom: '2025-01-01', bankAccountNumber: '1' }), 201);
    await attend(ctx, emp.id, daysOf([1, 2, 3, 4, 5], 2026, 4), 8, 2026, 4);
    expectStatus(await ctx.t.post(SEED).send({ financialYear: FY }), 200);

    const tds = async () => { const id = await newRun(ctx, '2026-04'); await calculate(ctx, id); const v = (await rows(ctx, id))[0].inputs.tdsAmount; await ctx.a.delete(`/api/payroll/runs/${id}`).expect(200); return v; };
    expect(await tds()).toBe(0);                                                                   // 12L CTC: the 87A rebate makes it tax-free

    const newRegime = (await list(ctx.t)).find((s) => s.regime === 'new');
    expectStatus(await ctx.t.patch(`${BASE}/${newRegime._id}`).send({ rebateThreshold: 0, rebateMax: 0, marginalRelief: false }), 200); // remove the rebate by hand
    const withoutRebate = await tds();
    expect(withoutRebate).toBeGreaterThan(0);                                                      // now tax is charged: the edit took effect
    // 12L - 75k = 11.25L taxable: 4L@5% (4-8L) = 20,000 + 3.25L@10% (8-12L) = 32,500 -> 52,500; +4% cess = 54,600; /12 = 4,550
    expect(withoutRebate).toBe(4550);

    expectStatus(await ctx.t.patch(`${BASE}/${newRegime._id}`).send({ cessPercent: 0 }), 200);
    expect(await tds()).toBe(4375);                                                                // 52,500 / 12 with no cess
  });
});
