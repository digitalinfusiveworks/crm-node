/**
 * Accounting journal: lines are grouped by each component's Accounting Code. Components with no code are lumped together and the
 * lump is labelled as such (it used to borrow the first component's name: "Basic ₹3,00,000").
 */
import { expectStatus } from '../helpers/api';
import { WEEKDAYS, setupWorkspace, attend, newRun, calculate, finish } from '../helpers/payrollPeriod';

const W = WEEKDAYS();

async function journal(ctx: Awaited<ReturnType<typeof setupWorkspace>>) {
  await attend(ctx, ctx.emps[0].id, W);
  const id = await newRun(ctx); await calculate(ctx, id); await finish(ctx, id);
  expectStatus(await ctx.t.post('/api/payroll/exports/accounting').send({ payrollRunId: id }), 202);
  let entry: any;
  for (let i = 0; i < 80 && !entry; i++) { entry = (await ctx.t.get('/api/payroll/exports/accounting').query({ payrollRunId: id })).body.entries?.[0]; if (!entry) await new Promise((r) => setTimeout(r, 50)); }
  expect(entry).toBeTruthy();
  return entry;
}
const byCode = (entry: any) => Object.fromEntries(entry.lines.map((l: any) => [l.glAccountCode, l]));

describe('Accounting journal labels', () => {
  it('TC-PAY-310 [was misleading] with no Accounting Codes set, the lumped lines are labelled as unmapped, not with one component\'s name', async () => {
    const ctx = await setupWorkspace();
    const entry = await journal(ctx);
    const l = byCode(entry);
    expect(Object.keys(l).sort()).toEqual(['SALARY_PAYABLE', 'UNMAPPED_CREDIT', 'UNMAPPED_DEBIT']);
    expect(l.UNMAPPED_DEBIT).toMatchObject({ debit: 42000, credit: 0 });          // Basic 30,000 + HRA 12,000
    expect(l.UNMAPPED_CREDIT).toMatchObject({ credit: 1800, debit: 0 });          // PF
    expect(l.SALARY_PAYABLE).toMatchObject({ credit: 40200 });
    expect(l.UNMAPPED_DEBIT.glAccountName).toMatch(/^Unmapped/);
    expect(l.UNMAPPED_DEBIT.glAccountName).not.toMatch(/basic/i);
    expect(l.UNMAPPED_CREDIT.glAccountName).toMatch(/^Unmapped/);
    expect(l.UNMAPPED_CREDIT.glAccountName).not.toMatch(/PF/);
    expect(entry.totalDebit).toBe(entry.totalCredit);                              // still balanced
  });

  it('TC-PAY-311 once each component has an Accounting Code the journal splits into one line per account, correctly named, and still balances', async () => {
    const ctx = await setupWorkspace();
    const { basic, hra, pf } = ctx.comps;
    expectStatus(await ctx.t.put(`/api/salary-components/${basic._id}`).send({ accountingCode: '5001' }), 200);
    expectStatus(await ctx.t.put(`/api/salary-components/${hra._id}`).send({ accountingCode: '5002' }), 200);
    expectStatus(await ctx.t.put(`/api/salary-components/${pf._id}`).send({ accountingCode: '2101' }), 200);
    const entry = await journal(ctx);
    const l = byCode(entry);
    expect(Object.keys(l).sort()).toEqual(['2101', '5001', '5002', 'SALARY_PAYABLE']);
    expect(l['5001']).toMatchObject({ glAccountName: 'Basic', debit: 30000 });
    expect(l['5002']).toMatchObject({ glAccountName: 'HRA', debit: 12000 });
    expect(l['2101']).toMatchObject({ glAccountName: 'PF', credit: 1800 });
    expect(entry.totalDebit).toBe(42000);
    expect(entry.totalCredit).toBe(42000);
  });

  it('TC-PAY-312 a partly-mapped setup keeps the mapped lines named and lumps only the rest, still balanced', async () => {
    const ctx = await setupWorkspace();
    expectStatus(await ctx.t.put(`/api/salary-components/${ctx.comps.basic._id}`).send({ accountingCode: '5001' }), 200);
    const entry = await journal(ctx);
    const l = byCode(entry);
    expect(l['5001']).toMatchObject({ glAccountName: 'Basic', debit: 30000 });
    expect(l.UNMAPPED_DEBIT).toMatchObject({ debit: 12000 });                      // only HRA is left unmapped
    expect(l.UNMAPPED_DEBIT.glAccountName).toMatch(/^Unmapped/);
    expect(entry.totalDebit).toBe(entry.totalCredit);
  });
});
