/**
 * Payroll pay accuracy, end to end through the real API: working days from Shifts, joiners / leavers, leave and
 * earned-leave cover, variable pay, off-cycle, reimbursements, adjustments, loans, TDS, and a transactional Lock.
 *
 * Fixture pay: BASIC 30,000 + HRA 12,000 = 42,000 gross; PF 1,800; May 2026 has 21 Mon–Fri working days.
 */
import mongoose from 'mongoose';
import { as, expectStatus } from '../helpers/api';
import {
  PERIOD, Y, M, WEEKDAYS, daysOf, keyOf, setupWorkspace, assignSalary, attend, approvedLeave, approvedClaim,
  newRun, calculate, rows, line, finish, Ctx,
} from '../helpers/payrollPeriod';
import TeamMember from '../../src/models/TeamMember';
import Expense from '../../src/models/Expense';
import Loan from '../../src/models/Loan';
import LoanRepayment from '../../src/models/LoanRepayment';
import Payslip from '../../src/models/Payslip';
import PayrollAdjustment from '../../src/models/PayrollAdjustment';
import EarnedLeaveDeduction from '../../src/models/EarnedLeaveDeduction';
import PayrollRun from '../../src/models/PayrollRun';
import { istDayStart } from '../../src/utils/istDate';

const W = WEEKDAYS();

describe('Working days come from the Shift (Mon–Fri by default), per employee', () => {
  it('TC-PAY-100 full weekday attendance in a Mon–Fri workspace pays the FULL month (was ~84%: payroll counted Saturdays as working)', async () => {
    const ctx = await setupWorkspace();
    await attend(ctx, ctx.emps[0].id, W);
    const id = await newRun(ctx);
    await calculate(ctx, id);
    const [r] = await rows(ctx, id);
    expect(W).toHaveLength(21);
    expect(r.inputs).toMatchObject({ workingDays: 21, presentDays: 21, lopDays: 0 });
    expect(r.grossEarnings).toBe(42000);
    expect(r.netPay).toBe(40200);
    expect(r.status).toBe('CALCULATED');
  });

  it('TC-PAY-101 working on weekends does not cover for an absence on a working day (reported as offDayWorked)', async () => {
    const ctx = await setupWorkspace();
    await attend(ctx, ctx.emps[0].id, [...W.slice(0, 20), ...daysOf([6]).slice(0, 2)]); // 20 weekdays + 2 Saturdays
    const id = await newRun(ctx); await calculate(ctx, id);
    const [r] = await rows(ctx, id);
    expect(r.inputs).toMatchObject({ presentDays: 20, lopDays: 1, offDayWorked: 2 });
    expect(r.grossEarnings).toBe(40000); // 42,000 x 20/21
  });

  it('TC-PAY-102 a holiday is a paid non-working day: it neither needs attendance nor counts as LOP', async () => {
    const ctx = await setupWorkspace();
    const holidayDay = W[10];
    expectStatus(await ctx.t.post('/api/holidays').send({ name: 'Founders Day', date: keyOf(holidayDay) }), 201);
    await attend(ctx, ctx.emps[0].id, W.filter((d) => d !== holidayDay));
    const id = await newRun(ctx); await calculate(ctx, id);
    const [r] = await rows(ctx, id);
    expect(r.inputs).toMatchObject({ workingDays: 20, presentDays: 20, lopDays: 0 });
    expect(r.grossEarnings).toBe(42000);
  });
});

describe('Joiners and leavers', () => {
  it('TC-PAY-110 [was a bug] a mid-month joiner who attends every payable day gets 10/21 of the salary, not all of it', async () => {
    const ctx = await setupWorkspace({ employees: 2 });
    const [joiner, future] = ctx.emps;
    await TeamMember.updateOne({ _id: joiner.id }, { joiningDate: new Date('2026-05-18T00:00:00+05:30') });
    await TeamMember.updateOne({ _id: future.id }, { joiningDate: new Date('2026-06-10T00:00:00+05:30') }); // not yet joined
    await attend(ctx, joiner.id, W.filter((d) => d >= 18));
    const id = await newRun(ctx); await calculate(ctx, id);
    const rs = await rows(ctx, id);
    expect(rs).toHaveLength(1); // the future joiner is not in this run
    expect(rs[0]).toMatchObject({ isNewJoiner: true, proratedDays: 10 });
    expect(rs[0].inputs.lopDays).toBe(0);
    expect(rs[0].grossEarnings).toBe(20000); // 14,286 + 5,714
  });

  it('TC-PAY-111 Full & Final pays the final month up to the last working day and takes the person out of the regular run', async () => {
    const ctx = await setupWorkspace({ employees: 2 });
    const [leaver, stayer] = ctx.emps;
    await attend(ctx, leaver.id, W.filter((d) => d <= 15)); // last working day: Fri 15 May = 11 weekdays
    await attend(ctx, stayer.id, W);

    const fnf = await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: leaver.id, period: PERIOD, lastWorkingDate: '2026-05-15' });
    expectStatus(fnf, 201);
    const fnfRows = (await calculate(ctx, fnf.body.run._id), await rows(ctx, fnf.body.run._id));
    expect(fnfRows).toHaveLength(1);
    expect(fnfRows[0]).toMatchObject({ isExit: true, proratedDays: 11, grossEarnings: 22000 }); // 42,000 x 11/21

    // A second F&F for the same person is refused; the regular run now leaves them out (no double pay).
    expect((await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: leaver.id, period: PERIOD, lastWorkingDate: '2026-05-15' })).status).toBe(409);
    const regular = await newRun(ctx); await calculate(ctx, regular);
    const reg = await rows(ctx, regular);
    expect(reg.map((r) => String(r.employeeId))).toEqual([stayer.id]);
    const pre = await ctx.a.get(`/api/payroll/runs/${regular}/preflight`);
    expect(pre.body.checks.find((c: any) => c.code === 'SETTLED_VIA_FNF')).toBeTruthy();
  });

  it('TC-PAY-112 a Full & Final in a month a LOCKED regular run already paid does not pay the salary a second time', async () => {
    const ctx = await setupWorkspace();
    await attend(ctx, ctx.emps[0].id, W);
    const regular = await newRun(ctx); await calculate(ctx, regular); await finish(ctx, regular);
    const fnf = await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: ctx.emps[0].id, period: PERIOD, lastWorkingDate: '2026-05-29' });
    expectStatus(fnf, 201);
    await calculate(ctx, fnf.body.run._id);
    const [r] = await rows(ctx, fnf.body.run._id);
    expect(line(r, 'BASIC')).toBeUndefined();
    expect(line(r, 'HRA')).toBeUndefined();
    expect(r.grossEarnings).toBe(0);
  });
});

describe('Leave and earned-leave cover', () => {
  it('TC-PAY-120 approved leave and auto-deducted Earned Leave both count as paid days', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W.slice(0, 19));
    await approvedLeave(ctx, e, W[19], W[19], 1);
    await EarnedLeaveDeduction.create({ workspaceId: ctx.owner.id, teamMemberId: e, leaveTypeId: new mongoose.Types.ObjectId(), date: istDayStart(Y, M - 1, W[20]), reason: 'absent', amount: 1 });
    const id = await newRun(ctx); await calculate(ctx, id);
    const [r] = await rows(ctx, id);
    expect(r.inputs).toMatchObject({ presentDays: 19, paidLeaveDays: 2, lopDays: 0 });
    expect(r.grossEarnings).toBe(42000);
  });

  it('TC-PAY-121 a leave that spans into the previous month only counts the days inside this period', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W.slice(3)); // present except the first three weekdays (1, 4, 5 May)
    // Approved leave 27 Apr -> 5 May: only 1, 4 and 5 May fall in this period.
    await approvedLeave(ctx, e, 27, 5, 7, { month: 4 }).then(async (l) => { l.endDate = istDayStart(Y, M - 1, 5); await l.save(); });
    const id = await newRun(ctx); await calculate(ctx, id);
    const [r] = await rows(ctx, id);
    expect(r.inputs.paidLeaveDays).toBe(3);
    expect(r.grossEarnings).toBe(42000);
  });
});

describe('Variable pay: persisted inputs, off-cycle, staleness', () => {
  it('TC-PAY-130 overtime / bonus / arrears are saved on the run and survive Recalculate; changing them marks the run stale', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const id = await newRun(ctx);
    expectStatus(await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [{ employeeId: e, overtimeAmount: 1000, bonusAmount: 5000, arrearAmount: 250 }] }), 200);
    await calculate(ctx, id);
    let [r] = await rows(ctx, id);
    expect([line(r, 'OVERTIME')?.amount, line(r, 'BONUS')?.amount, line(r, 'ARREARS')?.amount]).toEqual([1000, 5000, 250]);
    expect(r.grossEarnings).toBe(48250);

    await calculate(ctx, id); // no body: inputs must not vanish
    [r] = await rows(ctx, id);
    expect(line(r, 'BONUS')?.amount).toBe(5000);
    expect((await ctx.a.get(`/api/payroll/runs/${id}`)).body.run.manualInputs[0]).toMatchObject({ bonusAmount: 5000 });

    expectStatus(await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [{ employeeId: e, bonusAmount: 6000 }] }), 200);
    const stale = await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({});
    expect(stale.status).toBe(409);
    expect(stale.body.message).toMatch(/recalculate/i);
    expect((await ctx.a.post(`/api/payroll/runs/${id}/validate`).send({})).body.valid).toBe(false);
    await calculate(ctx, id);
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/submit-review`).send({}), 200);
  });

  it('TC-PAY-131 input validation: negative / non-numeric amounts and employees from elsewhere are refused; locked runs cannot be edited', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    const id = await newRun(ctx);
    expect((await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [{ employeeId: e, bonusAmount: -5 }] })).status).toBe(400);
    expect((await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [{ employeeId: e, bonusAmount: 'lots' }] })).status).toBe(400);
    expect((await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [{ employeeId: new mongoose.Types.ObjectId().toString(), bonusAmount: 5 }] })).status).toBe(404);
    expect((await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: 'nope' })).status).toBe(400);
    expect((await as(ctx.emps[0].token).put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [] })).status).toBe(403);
    await attend(ctx, e, W); await calculate(ctx, id); await finish(ctx, id);
    expect((await ctx.a.put(`/api/payroll/runs/${id}/inputs`).send({ inputs: [{ employeeId: e, bonusAmount: 1 }] })).status).toBe(409);
  });

  it('TC-PAY-132 [was a bug] an off-cycle "bonus run" pays the bonus ONLY — not a second salary — and can lock beside the regular run', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const regular = await newRun(ctx); await calculate(ctx, regular); await finish(ctx, regular);

    const off = await ctx.a.post('/api/payroll/runs/off-cycle').send({ period: PERIOD, employeeIds: [e] });
    expectStatus(off, 201);
    const offId = off.body.run._id;
    expectStatus(await ctx.a.put(`/api/payroll/runs/${offId}/inputs`).send({ inputs: [{ employeeId: e, bonusAmount: 10000 }] }), 200);
    await calculate(ctx, offId);
    const [r] = await rows(ctx, offId);
    expect(r.earnings.map((x: any) => x.code)).toEqual(['BONUS']);
    expect(r.grossEarnings).toBe(10000);
    expect(r.deductions).toEqual([]);
    await finish(ctx, offId); // used to fail: same payslip number as the regular run's

    const slips = (await ctx.t.get('/api/payslips').query({ period: PERIOD })).body.payslips;
    expect(slips).toHaveLength(2);
    expect(new Set(slips.map((s: any) => s.payslipNumber)).size).toBe(2);
    expect(slips.map((s: any) => s.payslipType).sort()).toEqual(['off_cycle', 'regular']);
  });

  it('TC-PAY-133 off-cycle and Full & Final runs cannot be created through the generic route (they would apply to EVERY employee)', async () => {
    const ctx = await setupWorkspace();
    for (const runType of ['off_cycle', 'full_and_final']) {
      const r = await ctx.a.post('/api/payroll/runs').send({ period: PERIOD, runType });
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/off-cycle|full-and-final/i);
    }
  });
});

describe('Reimbursements, adjustments and loans', () => {
  it('TC-PAY-140 reimbursements: older unpaid claims are picked up, are not taxable, are marked PAID on Lock, never paid twice, and restored on Unlock', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const claim = await approvedClaim(ctx, e, 3000, new Date('2026-03-10')); // a PREVIOUS month's claim

    const id = await newRun(ctx); await calculate(ctx, id);
    let [r] = await rows(ctx, id);
    expect(line(r, 'REIMBURSEMENT')?.amount).toBe(3000);
    expect(r.grossEarnings).toBe(45000);
    expect(r.taxableGross).toBe(42000); // reimbursement is not income

    // A second run calculated while the first is still open must not include the same claim.
    const off = await ctx.a.post('/api/payroll/runs/off-cycle').send({ period: PERIOD, employeeIds: [e] });
    await calculate(ctx, off.body.run._id);
    expect(line((await rows(ctx, off.body.run._id))[0], 'REIMBURSEMENT')).toBeUndefined();

    await finish(ctx, id);
    const paid: any = await Expense.findById(claim).lean();
    expect(paid.paymentStatus).toBe('PAID');
    expect(String(paid.payrollRunId)).toBe(id);
    expect(paid.paymentReference).toMatch(/^PAYROLL-2026-05-/);

    expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/unlock`).send({ reason: 'wrong claim' }), 200);
    const back: any = await Expense.findById(claim).lean();
    expect(back.paymentStatus).toBe('PENDING');
    expect(back.payrollRunId).toBeNull();
    expect(back.paymentReference).toBeUndefined();
  });

  it('TC-PAY-141 [was a bug] an adjustment created AFTER Calculate is not swallowed by Lock — it waits for the next run', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const first = await newRun(ctx); await calculate(ctx, first); await finish(ctx, first);
    const adjA = await ctx.a.post(`/api/payroll/runs/${first}/adjustments`).send({ employeeId: e, type: 'arrear', amount: 500, reason: 'A' });
    expectStatus(adjA, 201);

    const off = (await ctx.a.post('/api/payroll/runs/off-cycle').send({ period: PERIOD, employeeIds: [e] })).body.run._id;
    await calculate(ctx, off);
    expect(line((await rows(ctx, off))[0], 'ADJUSTMENT')?.amount).toBe(500);

    const adjB = await ctx.a.post(`/api/payroll/runs/${first}/adjustments`).send({ employeeId: e, type: 'arrear', amount: 700, reason: 'B (entered after calculate)' });
    expectStatus(adjB, 201);
    await finish(ctx, off);

    expect((await PayrollAdjustment.findById(adjA.body.adjustment._id).lean())!.status).toBe('applied');
    expect((await PayrollAdjustment.findById(adjB.body.adjustment._id).lean())!.status).toBe('pending'); // still owed to the employee
  });

  it('TC-PAY-142 adjustments are validated: employee must be in the run, amount non-zero, reversal always reduces pay', async () => {
    const ctx = await setupWorkspace({ employees: 2 });
    const [e1, e2] = ctx.emps;
    await attend(ctx, e1.id, W);
    await TeamMember.updateOne({ _id: e2.id }, { isEmployee: false }); // not in the run
    const id = await newRun(ctx); await calculate(ctx, id); await finish(ctx, id);
    const post = (b: any) => ctx.a.post(`/api/payroll/runs/${id}/adjustments`).send({ type: 'correction', reason: 'r', ...b });
    expect((await post({ employeeId: e2.id, amount: 100 })).status).toBe(400);
    expect((await post({ employeeId: e1.id, amount: 0 })).status).toBe(400);
    expect((await post({ employeeId: e1.id, amount: 'abc' })).status).toBe(400);
    const rev = await post({ employeeId: e1.id, type: 'reversal', amount: 300 });
    expectStatus(rev, 201);
    expect(rev.body.adjustment.amount).toBe(-300);
  });

  it('TC-PAY-143 loans: EMI recovered on Lock exactly as calculated, a not-yet-started loan is skipped, and Unlock gives the balance back', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const l1 = await ctx.t.post('/api/loans').send({ employeeId: e, type: 'loan', principal: 10000, emiAmount: 2000, startDate: '2026-01-01' });
    const l2 = await ctx.t.post('/api/loans').send({ employeeId: e, type: 'advance', principal: 5000, emiAmount: 500, startDate: '2026-07-01' }); // starts later
    expectStatus(l1, 201); expectStatus(l2, 201);

    const id = await newRun(ctx); await calculate(ctx, id);
    const [r] = await rows(ctx, id);
    expect(line(r, 'LOAN_EMI', 'deductions')?.amount).toBe(2000);
    expect(r.inputs.loanAllocations).toHaveLength(1);

    await finish(ctx, id);
    expect((await Loan.findById(l1.body.loan._id).lean())!.outstandingBalance).toBe(8000);
    expect((await Loan.findById(l2.body.loan._id).lean())!.outstandingBalance).toBe(5000);
    expect(await LoanRepayment.countDocuments({ payrollRunId: id })).toBe(1);

    expectStatus(await ctx.t.post(`/api/payroll/runs/${id}/unlock`).send({ reason: 'redo' }), 200);
    expect((await Loan.findById(l1.body.loan._id).lean())!.outstandingBalance).toBe(10000);
    expect(await LoanRepayment.countDocuments({ payrollRunId: id })).toBe(0);
    expect(await Payslip.countDocuments({ payrollRunId: id })).toBe(0);
  });

  it('TC-PAY-144 Full & Final recovers every active loan in full', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    await ctx.t.post('/api/loans').send({ employeeId: e, type: 'loan', principal: 9000, emiAmount: 1000, startDate: '2026-01-01' }).expect(201);
    const fnf = await ctx.a.post('/api/payroll/runs/full-and-final').send({ employeeId: e, period: PERIOD, lastWorkingDate: '2026-05-29' });
    await calculate(ctx, fnf.body.run._id);
    const [r] = await rows(ctx, fnf.body.run._id);
    expect(line(r, 'LOAN_EMI', 'deductions')?.amount).toBe(9000);
    expect((await PayrollRun.findById(fnf.body.run._id).lean())!.settlement!.loanRecoveryAmount).toBe(9000);
  });
});

describe('Lock is atomic', () => {
  it('TC-PAY-150 if something the run counted changed before Lock, Lock refuses (409) and applies NOTHING', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    const claim = await approvedClaim(ctx, e, 1200, new Date('2026-05-02'));
    await ctx.t.post('/api/loans').send({ employeeId: e, type: 'loan', principal: 10000, emiAmount: 2000, startDate: '2026-01-01' }).expect(201);
    const id = await newRun(ctx); await calculate(ctx, id);
    await finish(ctx, id, { lock: false });

    await Expense.updateOne({ _id: claim }, { paymentStatus: 'PAID' }); // paid elsewhere in the meantime
    const lock = await ctx.t.post(`/api/payroll/runs/${id}/lock`).send({});
    expect(lock.status).toBe(409);
    expect(lock.body.message).toMatch(/recalculate/i);

    expect((await PayrollRun.findById(id).lean())!.status).toBe('APPROVED');  // not half-locked
    expect(await Payslip.countDocuments({ payrollRunId: id })).toBe(0);
    expect(await LoanRepayment.countDocuments({ payrollRunId: id })).toBe(0);  // loan untouched
    expect((await Loan.findOne({ employeeId: e }).lean())!.outstandingBalance).toBe(10000);

    // Reopen -> recalculate (the claim is now excluded) -> lock succeeds.
    expectStatus(await ctx.a.post(`/api/payroll/runs/${id}/reopen`).send({ reason: 'claim paid elsewhere' }), 200);
    await calculate(ctx, id); await finish(ctx, id);
    expect((await PayrollRun.findById(id).lean())!.status).toBe('LOCKED');
  });

  it('TC-PAY-151 two simultaneous Calculate clicks never corrupt the run (no 500, rows replaced not doubled)', async () => {
    const ctx = await setupWorkspace({ employees: 3 });
    for (const e of ctx.emps) await attend(ctx, e.id, W);
    const id = await newRun(ctx);
    const results = await Promise.all([1, 2, 3].map(() => ctx.a.post(`/api/payroll/runs/${id}/calculate`).send({})));
    expect(results.map((r) => r.status).every((s) => s === 200 || s === 409)).toBe(true);
    expect(results.some((r) => r.status === 200)).toBe(true);
    expect(await rows(ctx, id)).toHaveLength(3);
  });
});

describe('Tax (TDS) in a run', () => {
  const APR = '2026-04';                         // month 1 of the financial year: a full-year projection with no history needed
  const APR_DAYS = () => daysOf([1, 2, 3, 4, 5], 2026, 4);
  async function taxWorkspace() {
    const ctx = await setupWorkspace({ employees: 2 });
    // A structure whose earnings always add up to CTC: Basic 50% + a balancing Special Allowance.
    const mk = async (b: any) => (await ctx.t.post('/api/salary-components').send(b)).body.component;
    const basic = await mk({ name: 'Basic CTC', code: 'BASICC', category: 'earning', calculationMethod: 'percentage', percentageValue: 50 });
    const spl = await mk({ name: 'Special', code: 'SPECIAL', category: 'earning', calculationMethod: 'balancing' });
    const st = (await ctx.t.post('/api/salary-structures').send({ name: 'CTC based', componentIds: [basic._id, spl._id], effectiveFrom: '2025-01-01' })).body.structure;
    const [low, high] = ctx.emps;
    const a1 = await ctx.t.post(`/api/employees/${low.id}/salary`).send({ salaryStructureId: st._id, annualCTC: 1_200_000, effectiveFrom: '2025-01-01', bankAccountNumber: '1' });
    const a2 = await ctx.t.post(`/api/employees/${high.id}/salary`).send({ salaryStructureId: st._id, annualCTC: 1_800_000, effectiveFrom: '2025-01-01', bankAccountNumber: '2' });
    expectStatus(a1, 201); expectStatus(a2, 201);
    expect(a1.body.warnings).toEqual([]); // balancing component => no CTC mismatch
    for (const e of ctx.emps) await attend(ctx, e.id, APR_DAYS(), 8, 2026, 4);
    return { ctx, low, high };
  }

  it('TC-PAY-160 with the FY 2026-27 defaults a Rs 12 lakh employee pays no TDS (87A) and a Rs 18 lakh employee pays the right amount', async () => {
    const { ctx, low, high } = await taxWorkspace();
    expectStatus(await ctx.t.post('/api/payroll/statutory/rules/seed').send({ financialYear: '2026-2027' }), 200);
    const id = await newRun(ctx, APR); await calculate(ctx, id);
    const rs = await rows(ctx, id);
    const lowRow = rs.find((r) => String(r.employeeId) === low.id); const highRow = rs.find((r) => String(r.employeeId) === high.id);
    expect(lowRow.grossEarnings).toBe(100000);
    expect(lowRow.inputs.tdsAmount).toBe(0);
    expect(line(lowRow, 'TDS', 'deductions')).toBeUndefined();
    // 18L CTC: taxable 17.25L -> 145,000 + 4% cess = 150,800 a year = 12,567 a month.
    expect(highRow.grossEarnings).toBe(150000);
    expect(highRow.inputs.tdsAmount).toBe(12567);
    expect(line(highRow, 'TDS', 'deductions')?.amount).toBe(12567);
  });

  it('TC-PAY-161 starting payroll mid-year: opening gross/TDS entered by the admin stop TDS being under-deducted', async () => {
    const { ctx, high } = await taxWorkspace();
    await ctx.t.post('/api/payroll/statutory/rules/seed').send({ financialYear: '2026-2027' });
    for (const e of ctx.emps) await attend(ctx, e.id, W);                       // May attendance (the month being run)
    const id1 = await newRun(ctx); await calculate(ctx, id1);                   // first run is MAY: April was never run here
    const pre = await ctx.a.get(`/api/payroll/runs/${id1}/preflight`);
    expect(pre.body.checks.find((c: any) => c.code === 'MID_YEAR_START')?.severity).toBe('warning');
    const without = (await rows(ctx, id1)).find((r) => String(r.employeeId) === high.id).inputs.tdsAmount;
    expect(without).toBe(10991); // ignores April: projects 11 months only
    await ctx.a.delete(`/api/payroll/runs/${id1}`).expect(200);

    expectStatus(await ctx.t.post(`/api/tax-declarations/${high.id}`).send({ financialYear: '2026-2027', openingGross: 150000, openingTds: 12567 }), 200);
    const id2 = await newRun(ctx); await calculate(ctx, id2);
    expect((await rows(ctx, id2)).find((r) => String(r.employeeId) === high.id).inputs.tdsAmount).toBe(12567);
    // ...and with opening balances for everyone the mid-year warning disappears.
    await ctx.t.post(`/api/tax-declarations/${ctx.emps[0].id}`).send({ financialYear: '2026-2027', openingGross: 100000, openingTds: 0 });
    expect((await ctx.a.get(`/api/payroll/runs/${id2}/preflight`)).body.checks.find((c: any) => c.code === 'MID_YEAR_START')).toBeUndefined();
    // members cannot set opening balances
    expect((await as(high.token).post('/api/tax-declarations/my').send({ financialYear: '2026-2027', openingGross: 999999, openingTds: 999999 })).status).toBe(200);
    const mine = (await as(high.token).get('/api/tax-declarations/my').query({ financialYear: '2026-2027' })).body.declaration;
    expect(mine.openingGross).toBe(150000); // untouched by the employee's own submit
  });

  it('TC-PAY-162 an off-cycle bonus is taxed as a one-off: the extra tax it causes is collected in that run', async () => {
    const { ctx, low } = await taxWorkspace();
    await ctx.t.post('/api/payroll/statutory/rules/seed').send({ financialYear: '2026-2027' });
    const off = (await ctx.a.post('/api/payroll/runs/off-cycle').send({ period: APR, employeeIds: [low.id] })).body.run._id;
    await ctx.a.put(`/api/payroll/runs/${off}/inputs`).send({ inputs: [{ employeeId: low.id, bonusAmount: 500000 }] });
    await calculate(ctx, off);
    const [r] = await rows(ctx, off);
    expect(r.grossEarnings).toBe(500000);
    // 12L CTC (no tax) + 5L bonus -> annual 17L: taxable 16.25L -> 20,000+40,000+60,000+(25,000*20%=5,000)=125,000 x1.04 = 130,000
    expect(r.inputs.tdsAmount).toBe(130000);
    expect(r.netPay).toBe(370000);
  });

  it('TC-PAY-163 [was a bug] ESI is not charged above the Rs 21,000 threshold when a salary is assigned', async () => {
    const ctx = await setupWorkspace({ employees: 1 });
    const mk = async (b: any) => (await ctx.t.post('/api/salary-components').send(b)).body.component;
    const basic = await mk({ name: 'Basic 100', code: 'B100', category: 'earning', calculationMethod: 'percentage', percentageValue: 100 });
    const esi = await mk({ name: 'ESI', code: 'ESI', category: 'deduction', calculationMethod: 'statutory_percentage', percentageValue: 0.75, statutoryType: 'ESI', statutoryWageCeiling: 21000, percentageOfComponentId: basic._id });
    const st = (await ctx.t.post('/api/salary-structures').send({ name: 'ESI st', componentIds: [basic._id, esi._id], effectiveFrom: '2025-01-01' })).body.structure;
    const hi = await assignSalary(ctx, ctx.emps[0].id, { salaryStructureId: st._id, annualCTC: 360_000 }); // 30,000 / month
    expect(hi.salary.components.find((c: any) => c.code === 'ESI').amount).toBe(0);
    const lo = await assignSalary(ctx, ctx.emps[0].id, { salaryStructureId: st._id, annualCTC: 240_000 }); // 20,000 / month
    expect(lo.salary.components.find((c: any) => c.code === 'ESI').amount).toBe(150);
  });
});

describe('Salary rows keep their bank details; salary is private', () => {
  it('TC-PAY-170 [was a bug] approving a salary revision keeps the employee\'s bank account', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    const rev = await ctx.t.post(`/api/employees/${e}/salary-revisions`).send({ reason: 'increment', annualCTC: 720000, effectiveDate: '2099-04-01', salaryStructureId: ctx.structure._id });
    expectStatus(rev, 201);
    expect(rev.body.warnings.length).toBeGreaterThan(0); // fixed components don't add up to CTC
    expectStatus(await as(ctx.admin!.token).post(`/api/salary-revisions/${rev.body.revision._id}/approve`).send({}), 200);
    const sal = (await ctx.t.get(`/api/employees/${e}/salary`)).body;
    expect(sal.upcoming.bankAccountNumber).toBe('123456789012');
    expect(sal.current.bankAccountNumber).toBe('123456789012');
    expect(sal.current.annualCTC).toBe(600000);   // today's salary is still the old one
    expect(sal.upcoming.annualCTC).toBe(720000);
  });

  it('TC-PAY-171 re-assigning a salary without bank fields keeps the existing bank details', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    expectStatus(await ctx.t.post(`/api/employees/${e}/salary`).send({ salaryStructureId: ctx.structure._id, annualCTC: 660000, effectiveFrom: '2026-01-01' }), 201);
    const sal = (await ctx.t.get(`/api/employees/${e}/salary`)).body;
    expect(sal.current.bankAccountNumber).toBe('123456789012');
  });

  it('TC-PAY-172 [was a bug] a colleague can no longer read another employee\'s salary; the employee and admins still can', async () => {
    const ctx = await setupWorkspace({ employees: 2 });
    const [a, b] = ctx.emps;
    expect((await as(b.token).get(`/api/employees/${a.id}/salary`)).status).toBe(403);
    expectStatus(await as(a.token).get(`/api/employees/${a.id}/salary`), 200);
    expect((await as(a.token).get(`/api/employees/${a.id}/salary`)).body.current.bankAccountNumber).toBeUndefined();
    expectStatus(await ctx.t.get(`/api/employees/${a.id}/salary`), 200);
  });
});

describe('Accounting export', () => {
  it('TC-PAY-180 [was a bug] the journal balances: debits = credits, with net salary payable posted', async () => {
    const ctx = await setupWorkspace();
    const e = ctx.emps[0].id;
    await attend(ctx, e, W);
    await ctx.t.post('/api/loans').send({ employeeId: e, type: 'loan', principal: 10000, emiAmount: 2000, startDate: '2026-01-01' });
    await approvedClaim(ctx, e, 1000, new Date('2026-05-03'));
    const id = await newRun(ctx); await calculate(ctx, id); await finish(ctx, id);
    expectStatus(await ctx.t.post('/api/payroll/exports/accounting').send({ payrollRunId: id }), 202);
    let entry: any;
    for (let i = 0; i < 80 && !entry; i++) { entry = (await ctx.t.get('/api/payroll/exports/accounting').query({ payrollRunId: id })).body.entries?.[0]; if (!entry) await new Promise((r) => setTimeout(r, 50)); }
    expect(entry).toBeTruthy();
    expect(entry.totalDebit).toBe(entry.totalCredit);
    const salary = entry.lines.find((l: any) => l.glAccountCode === 'SALARY_PAYABLE');
    const [r] = await rows(ctx, id);
    expect(salary.credit).toBe(r.netPay);
    expect(entry.totalDebit).toBe(r.grossEarnings); // 42,000 + 1,000 reimbursement; no employer contributions in this fixture
    expect(entry.lines.map((l: any) => l.glAccountCode)).toEqual(expect.arrayContaining(['LOAN_RECOVERY', 'REIMBURSEMENT_EXPENSE']));
  });
});
