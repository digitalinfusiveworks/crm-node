/**
 * The per-employee pay engine: proration (incl. joiners/leavers), run-type behaviour, taxable income, rounding.
 */
import { calculateEmployeePayroll, EngineComponentRef } from '../../../src/services/payrollCalculationEngine';

const comps: EngineComponentRef[] = [
  { componentId: '1', code: 'BASIC', name: 'Basic', category: 'earning', amount: 30000, isProRata: true, isActive: true },
  { componentId: '2', code: 'HRA', name: 'HRA', category: 'earning', amount: 12000, isProRata: true, isActive: true },
  { componentId: '3', code: 'PF', name: 'PF', category: 'deduction', amount: 1800, isProRata: true, isActive: true },
];
const base = {
  components: comps, workingDays: 21, presentDays: 0, paidLeaveDays: 0, isNewJoiner: false, isExit: false,
  hasBankInfo: true, hasSalaryAssigned: true, runType: 'regular' as const, roundingRule: 'nearest' as const, decimalPlaces: 0,
};
const run = (o: any) => calculateEmployeePayroll({ ...base, ...o });

describe('services/payrollCalculationEngine — proration', () => {
  it('TC-UNIT-ENG-001 full attendance pays the full month; half the month pays half', () => {
    expect(run({ paidDays: 21 })).toMatchObject({ grossEarnings: 42000, netPay: 40200, lopDays: 0, status: 'CALCULATED' });
    expect(run({ paidDays: 10.5 })).toMatchObject({ grossEarnings: 21000, lopDays: 10.5 });
  });

  it('TC-UNIT-ENG-002 [was a bug] a joiner employed for 10 of 21 working days who attends all 10 is paid 10/21, not 100%', () => {
    const r = run({ isNewJoiner: true, proratedDays: 10, paidDays: 10 });
    expect(r.grossEarnings).toBe(20000);          // 42,000 x 10/21
    expect(r.lopDays).toBe(0);                    // days before joining are not loss of pay
    expect(r.earnings.every((e) => e.isProRated)).toBe(true);
  });

  it('TC-UNIT-ENG-003 [was a bug] a leaver is pro-rated the same way, and missed days inside the employed window are LOP', () => {
    const r = run({ isExit: true, proratedDays: 10, paidDays: 8 });
    expect(r.grossEarnings).toBe(16000);          // 42,000 x 8/21
    expect(r.lopDays).toBe(2);
  });

  it('TC-UNIT-ENG-004 credited days can never exceed the days employed (or the working days)', () => {
    expect(run({ proratedDays: 10, isNewJoiner: true, paidDays: 99 }).grossEarnings).toBe(20000);
    expect(run({ paidDays: 99 }).grossEarnings).toBe(42000);
  });

  it('TC-UNIT-ENG-005 legacy present+leave inputs still work when paidDays is not supplied', () => {
    expect(run({ presentDays: 15, paidLeaveDays: 6 }).grossEarnings).toBe(42000);
  });

  it('TC-UNIT-ENG-006 employed on no working day of the period -> no fixed pay and a "nothing to pay" warning', () => {
    const r = run({ isExit: true, proratedDays: 0, paidDays: 0 });
    expect(r.grossEarnings).toBe(0);
    expect(r.exceptions.map((e) => e.code)).toContain('NOTHING_TO_PAY');
    expect(r.exceptions.map((e) => e.code)).not.toContain('MISSING_ATTENDANCE');
  });
});

describe('services/payrollCalculationEngine — run types', () => {
  it('TC-UNIT-ENG-010 an off-cycle run pays ONLY what was entered (no second salary) and needs no salary assignment', () => {
    const r = run({ runType: 'off_cycle', hasSalaryAssigned: false, components: [], bonusAmount: 10000, paidDays: 0 });
    expect(r.earnings.map((e) => e.code)).toEqual(['BONUS']);
    expect(r.grossEarnings).toBe(10000);
    expect(r.status).toBe('CALCULATED');
    expect(r.exceptions.map((e) => e.code)).not.toContain('MISSING_SALARY_STRUCTURE');
    expect(r.exceptions.map((e) => e.code)).not.toContain('MISSING_ATTENDANCE');
  });

  it('TC-UNIT-ENG-011 an off-cycle run with the structure supplied still skips the fixed components', () => {
    const r = run({ runType: 'off_cycle', bonusAmount: 5000, paidDays: 21 });
    expect(r.earnings.map((e) => e.code)).toEqual(['BONUS']);
    expect(r.deductions).toEqual([]);
  });

  it('TC-UNIT-ENG-012 an off-cycle row with nothing entered is flagged, not silently paid zero', () => {
    const r = run({ runType: 'off_cycle', paidDays: 0 });
    expect(r.exceptions.map((e) => e.code)).toContain('NOTHING_TO_PAY');
  });

  it('TC-UNIT-ENG-013 skipFixedPay (Full & Final for a month already paid) pays encashment but not the salary again', () => {
    const r = run({ runType: 'full_and_final', skipFixedPay: true, leaveEncashmentAmount: 7000, paidDays: 21 });
    expect(r.earnings.map((e) => e.code)).toEqual(['LEAVE_ENCASHMENT']);
  });

  it('TC-UNIT-ENG-014 a regular run still blocks an employee with no salary', () => {
    const r = run({ hasSalaryAssigned: false });
    expect(r.status).toBe('EXCEPTION');
    expect(r.exceptions[0].code).toBe('MISSING_SALARY_STRUCTURE');
  });
});

describe('services/payrollCalculationEngine — taxable income & rounding', () => {
  it('TC-UNIT-ENG-020 reimbursements are paid but are NOT taxable income', () => {
    const r = run({ paidDays: 21, reimbursementAmount: 3000 });
    expect(r.grossEarnings).toBe(45000);
    expect(r.taxableGross).toBe(42000);
    expect(r.earnings.find((e) => e.code === 'REIMBURSEMENT')?.isTaxable).toBe(false);
  });

  it('TC-UNIT-ENG-021 a component flagged non-taxable is excluded from taxable gross', () => {
    const r = run({ paidDays: 21, components: [{ ...comps[0] }, { ...comps[1], isTaxable: false }, comps[2]] });
    expect(r.taxableGross).toBe(30000);
  });

  it('TC-UNIT-ENG-022 [was a bug] 2-decimal "round up" no longer adds a paisa to an exact amount (floating-point noise)', () => {
    const r = run({ paidDays: 21, components: [{ ...comps[0], amount: 1234.56 }], roundingRule: 'up', decimalPlaces: 2 });
    expect(r.grossEarnings).toBe(1234.56);
  });

  it('TC-UNIT-ENG-023 an employee with all days absent is flagged MISSING_ATTENDANCE, a joiner is not', () => {
    expect(run({ paidDays: 0 }).exceptions.map((e) => e.code)).toContain('MISSING_ATTENDANCE');
    expect(run({ paidDays: 0, isNewJoiner: true, proratedDays: 5 }).exceptions.map((e) => e.code)).not.toContain('MISSING_ATTENDANCE');
  });
});
