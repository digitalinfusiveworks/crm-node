import TeamMember from '../models/TeamMember';
import PayrollGroup from '../models/PayrollGroup';
import PayrollConfiguration from '../models/PayrollConfiguration';
import PayrollPeriod from '../models/PayrollPeriod';
import PayrollRun, { IPayrollRun } from '../models/PayrollRun';
import PayrollEmployee from '../models/PayrollEmployee';
import PayrollAdjustment from '../models/PayrollAdjustment';
import EmployeeSalary from '../models/EmployeeSalary';
import SalaryComponent from '../models/SalaryComponent';
import Attendance from '../models/Attendance';
import LeaveRequest from '../models/LeaveRequest';
import LeaveBalance from '../models/LeaveBalance';
import LeaveType from '../models/LeaveType';
import EarnedLeaveDeduction from '../models/EarnedLeaveDeduction';
import Expense from '../models/Expense';
import Loan from '../models/Loan';
import TaxSlab from '../models/TaxSlab';
import TaxDeclaration from '../models/TaxDeclaration';
import User from '../models/User';
import { DEFAULT_ATTENDANCE_SETTINGS } from '../utils/attendanceStatus';
import { dayStatusFor, needsReview } from '../utils/dayRules';
import { halfDayWfhHours } from './dayRequirements';
import { istMonthRange, istDateKey } from '../utils/istDate';
import { workingDateKeys } from '../utils/workingDays';
import { getHolidayMap } from './holidayService';
import { getWeeklyOffDaysByMember } from './weeklyOff';
import { EXCEPTION_CODES, calculateEmployeePayroll, EngineComponentRef } from './payrollCalculationEngine';
import { computeDayCredits } from './payrollAttendance';
import { sumMoney } from '../utils/payrollMath';
import { financialYearFor } from './statutoryCalculationService';
import { projectMonthlyTds, projectOneOffTds, projectFinalSettlementTds } from './taxProjectionService';
import { loadYtdByEmployee } from './payrollHelpers';

// ─── Context shared by Calculate and Pre-flight ──────────────────────────

export interface RunWindow { start: Date; end: Date; startKey: string; endKey: string }

/** The date window a run covers: its calendar entry (PayrollPeriod) when linked, else the calendar month of `period`. */
export async function resolvePeriodWindow(workspaceId: any, run: Pick<IPayrollRun, 'payrollPeriodId' | 'period'>): Promise<RunWindow> {
  let start: Date; let end: Date;
  const p = run.payrollPeriodId ? await PayrollPeriod.findOne({ _id: run.payrollPeriodId, workspaceId }).lean() : null;
  if (p) { start = p.processingStart; end = p.processingEnd; }
  else { const r = istMonthRange(run.period); start = r.from; end = r.to; }
  return { start, end, startKey: istDateKey(start), endKey: istDateKey(end) };
}

export interface EligibleResult {
  employees: any[];                                   // will be paid in this run
  excluded: { employee: any; reason?: string }[];     // would have been, but were excluded from this run by the admin
  settledViaFnf: any[];                               // left out of a regular run because a Full & Final settles them
}

/**
 * Who is in a run.
 *  - Regular runs (no explicit list): active members flagged isEmployee, plus employees who left during the
 *    window. People who haven't joined yet, people already settled by a Full & Final run (period <= this one),
 *    and anyone the admin excluded are left out.
 *  - Off-cycle / Full & Final runs name their people explicitly - that is honoured as-is (any status, even
 *    someone just removed from the directory or archived in an earlier period).
 */
export async function loadEligibleEmployees(workspaceId: any, run: IPayrollRun, window: RunWindow): Promise<EligibleResult> {
  const explicit = !!(run.selectedEmployeeIds && run.selectedEmployeeIds.length);
  const filter: Record<string, any> = { invitedBy: workspaceId, isDeleted: false, status: { $in: ['active', 'archived'] } };
  if (explicit) filter._id = { $in: run.selectedEmployeeIds }; else filter.isEmployee = true;
  let pool: any[] = await TeamMember.find(filter).lean();

  if (!explicit) {
    pool = pool.filter((e) => e.status === 'active' || (e.archivedAt && e.archivedAt >= window.start && e.archivedAt <= window.end));
  }
  // Not joined yet by the end of the window -> not payable in this run.
  pool = pool.filter((e) => !e.joiningDate || istDateKey(e.joiningDate) <= window.endKey);

  if (run.payrollGroupId) {
    const group = await PayrollGroup.findOne({ _id: run.payrollGroupId, workspaceId, isDeleted: false }).lean();
    const memberSet = new Set((group?.memberIds || []).map(String));
    pool = pool.filter((e) => memberSet.has(String(e._id)));
  }

  let settledViaFnf: any[] = [];
  if (!explicit) {
    const fnfRuns = await PayrollRun.find({ workspaceId, isDeleted: false, runType: 'full_and_final', period: { $lte: run.period }, _id: { $ne: run._id } }).select('selectedEmployeeIds').lean();
    const settled = new Set(fnfRuns.flatMap((r: any) => (r.selectedEmployeeIds || []).map(String)));
    settledViaFnf = pool.filter((e) => settled.has(String(e._id)));
    pool = pool.filter((e) => !settled.has(String(e._id)));
  }

  const exclusionById = new Map((run.exclusions || []).map((x) => [String(x.employeeId), x.reason]));
  const excluded = pool.filter((e) => exclusionById.has(String(e._id))).map((employee) => ({ employee, reason: exclusionById.get(String(employee._id)) }));
  const employees = pool.filter((e) => !exclusionById.has(String(e._id)));
  return { employees, excluded, settledViaFnf };
}

/** The employment window inside a period: when they joined / left, and the working days they were actually employed for. */
export function employmentOf(emp: any, run: IPayrollRun, window: RunWindow) {
  const joinKey: string | null = emp.joiningDate ? istDateKey(emp.joiningDate) : null;
  const isNewJoiner = !!joinKey && joinKey >= window.startKey && joinKey <= window.endKey;

  let exitKey: string | null = null;
  if (run.runType === 'full_and_final' && run.settlement?.lastWorkingDate) exitKey = istDateKey(run.settlement.lastWorkingDate);
  else if (emp.status === 'archived' && emp.archivedAt) exitKey = istDateKey(emp.archivedAt);
  const isExit = !!exitKey && exitKey <= window.endKey;
  return { joinKey, exitKey, isNewJoiner, isExit };
}

/** 1-based month index within the financial year (1 = FY's first month). */
export function monthIndexInFy(period: string, fyStartMonth: number): number {
  const [, m] = period.split('-').map(Number);
  return ((m - fyStartMonth + 12) % 12) + 1;
}

export class NoEligibleEmployeesError extends Error {
  constructor() { super('No eligible employees found for this payroll group/period.'); }
}

// ─── The calculation pass ─────────────────────────────────────────────

export interface CalculatedRows {
  rows: any[];
  totals: { employeeCount: number; grossPayroll: number; netPayroll: number; employerCost: number; totalDeductions: number; exceptionCount: number };
  settlement?: { leaveEncashmentDays: number; leaveEncashmentAmount: number; loanRecoveryAmount: number };
}

export async function calculateRunRows(run: IPayrollRun): Promise<CalculatedRows> {
  const workspaceId = run.workspaceId;
  const config = await PayrollConfiguration.findOne({ workspaceId }).lean();
  const roundingRule = (config?.roundingRule || 'nearest') as any;
  const decimalPlaces = config?.decimalPlaces ?? 0;

  const window = await resolvePeriodWindow(workspaceId, run);
  const { start: periodStart, end: periodEnd } = window;
  // Holidays are paid non-working days: leaving them out of workingDays is what stops everyone being charged
  // loss-of-pay for a day nobody could attend.
  const holidays = await getHolidayMap(workspaceId, periodStart, periodEnd);

  const { employees } = await loadEligibleEmployees(workspaceId, run, window);
  if (!employees.length) throw new NoEligibleEmployeesError();
  const employeeIds = employees.map((e: any) => e._id);

  // Weekly offs come from each person's Shift (falling back to the workspace default shift) — the SAME source
  // attendance, leave and WFH use. They used to come from a separate payroll-only setting nobody could edit.
  const { defaultOff, byMember } = await getWeeklyOffDaysByMember(String(workspaceId), employees.map((e: any) => ({ _id: e._id, shiftId: e.shiftId })));
  const periodKeysByOffSignature = new Map<string, string[]>();
  const periodWorkingKeys = (off: number[]) => {
    const sig = [...off].sort().join(',');
    let keys = periodKeysByOffSignature.get(sig);
    if (!keys) { keys = workingDateKeys(periodStart, periodEnd, off, holidays); periodKeysByOffSignature.set(sig, keys); }
    return keys;
  };

  // ── Financial-year / tax setup
  const fyStartMonth = config?.financialYearStartMonth || 4;
  const financialYear = financialYearFor(run.period, fyStartMonth);
  const fyMonthIndex = monthIndexInFy(run.period, fyStartMonth);
  const monthsRemainingInFy = 13 - fyMonthIndex; // includes the current month
  const [runYear, runMonth] = run.period.split('-').map(Number);
  const fyStartYear = runMonth >= fyStartMonth ? runYear : runYear - 1;
  const fyStartPeriod = `${fyStartYear}-${String(fyStartMonth).padStart(2, '0')}`;

  const wsOwner = await User.findById(workspaceId).select('attendanceSettings').lean();
  const attendanceThresholds = (wsOwner as any)?.attendanceSettings ?? DEFAULT_ATTENDANCE_SETTINGS;

  const isFullAndFinal = run.runType === 'full_and_final';
  const isOffCycle = run.runType === 'off_cycle';

  // Things already claimed by ANOTHER unfinished/finished run's rows — never counted twice across runs.
  const [reservedExpenseIds, reservedAdjustmentIds] = await Promise.all([
    PayrollEmployee.distinct('inputs.reimbursementExpenseIds', { workspaceId, payrollRunId: { $ne: run._id } }),
    PayrollEmployee.distinct('inputs.adjustmentIds', { workspaceId, payrollRunId: { $ne: run._id } }),
  ]);

  const [
    salaries, attendanceRows, leaveRows, elRows, reimbursements, loans, previousRows, allComponents,
    pendingAdjustments, taxSlabs, taxDeclarations, ytd, previousCalcRows, alreadyPaidRegular,
  ] = await Promise.all([
    // Pick the salary by its EFFECTIVE WINDOW, not status === 'active' (a revision flips the old row to
    // 'superseded' immediately, even when the new one starts later). 'cancelled' rows are ignored.
    EmployeeSalary.find({ workspaceId, employeeId: { $in: employeeIds }, status: { $in: ['active', 'superseded'] }, effectiveFrom: { $lte: periodEnd }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: periodStart } }] })
      .select('+bankAccountNumber').sort({ effectiveFrom: -1 }).lean(),
    Attendance.find({ workspaceId, teamMemberId: { $in: employeeIds }, date: { $gte: periodStart, $lte: periodEnd } }).select('teamMemberId date dayStatus hoursWorked checkOut isAutoCheckout requiresReview correctionStatus').lean(),
    LeaveRequest.find({ workspaceId, requestedBy: { $in: employeeIds }, status: 'approved', startDate: { $lte: periodEnd }, endDate: { $gte: periodStart } }).lean(),
    EarnedLeaveDeduction.find({ workspaceId, teamMemberId: { $in: employeeIds }, date: { $gte: periodStart, $lte: periodEnd }, reversedAt: null }).select('teamMemberId date amount').lean(),
    // Every approved, unpaid claim up to the end of the window (not just this month's) that no other run has taken.
    Expense.find({
      workspaceId, expenseType: 'EMPLOYEE_CLAIM', employeeId: { $in: employeeIds }, status: 'APPROVED', reimbursementRequired: { $ne: false },
      paymentStatus: { $in: ['PENDING', 'NOT_APPLICABLE'] }, expenseDate: { $lte: periodEnd }, isDeleted: false, _id: { $nin: reservedExpenseIds },
    }).lean(),
    // Loans: an off-cycle run never recovers EMIs; a regular run only from the loan's start date; Full & Final recovers every active loan.
    isOffCycle ? Promise.resolve([] as any[])
      : Loan.find({ workspaceId, employeeId: { $in: employeeIds }, status: 'active', ...(isFullAndFinal ? {} : { startDate: { $lte: periodEnd } }) }).sort({ createdAt: 1 }).lean(),
    run.previousRunId ? PayrollEmployee.find({ workspaceId, payrollRunId: run.previousRunId }).select('employeeId netPay').lean() : Promise.resolve([] as any[]),
    SalaryComponent.find({ workspaceId }).lean(),
    PayrollAdjustment.find({ workspaceId, employeeId: { $in: employeeIds }, status: 'pending', _id: { $nin: reservedAdjustmentIds } }).lean(),
    TaxSlab.find({ workspaceId, financialYear, isActive: true, isDeleted: false }).lean(),
    TaxDeclaration.find({ workspaceId, employeeId: { $in: employeeIds }, financialYear }).lean(),
    loadYtdByEmployee(workspaceId, employeeIds, fyStartPeriod, run.period, run._id),
    PayrollEmployee.find({ workspaceId, payrollRunId: run._id }).select('employeeId exceptions').lean(),
    // A Full & Final in a month whose salary a LOCKED regular run already paid must not pay the fixed salary again.
    isFullAndFinal
      ? PayrollEmployee.find({
          workspaceId, employeeId: { $in: employeeIds }, period: run.period,
          payrollRunId: { $in: (await PayrollRun.find({ workspaceId, isDeleted: false, runType: 'regular', period: run.period, status: { $in: ['LOCKED', 'PUBLISHED'] } }).select('_id').lean()).map((r: any) => r._id) },
        }).select('employeeId').lean()
      : Promise.resolve([] as any[]),
  ]);

  const componentsById = new Map(allComponents.map((c: any) => [String(c._id), c]));
  const salaryByEmployee = new Map<string, any>();
  for (const s of salaries as any[]) { const k = String(s.employeeId); if (!salaryByEmployee.has(k)) salaryByEmployee.set(k, s); } // newest effectiveFrom first
  const attendanceByEmployee = new Map<string, { key: string; fraction: number }[]>();
  const wfhHours = await halfDayWfhHours(employeeIds, periodStart, periodEnd, attendanceThresholds);
  const unconfirmed = new Map<string, number>(); // employee → days nobody checked out of
  for (const a of attendanceRows as any[]) {
    if (needsReview(a)) {
      unconfirmed.set(String(a.teamMemberId), (unconfirmed.get(String(a.teamMemberId)) ?? 0) + 1);
      continue; // not counted as present until the times are confirmed
    }
    const dayStatus = a.checkOut
      ? dayStatusFor(a.hoursWorked, attendanceThresholds, wfhHours.get(`${a.teamMemberId}|${istDateKey(a.date)}`))
      : a.dayStatus;
    const fraction = dayStatus === 'present' ? 1 : dayStatus === 'half_day' ? 0.5 : 0;
    const k = String(a.teamMemberId);
    if (!attendanceByEmployee.has(k)) attendanceByEmployee.set(k, []);
    attendanceByEmployee.get(k)!.push({ key: istDateKey(a.date), fraction });
  }
  const leavesByEmployee = new Map<string, { startKey: string; endKey: string; totalDays: number }[]>();
  for (const l of leaveRows as any[]) {
    if (l.isLWP) continue;
    const k = String(l.requestedBy);
    if (!leavesByEmployee.has(k)) leavesByEmployee.set(k, []);
    leavesByEmployee.get(k)!.push({ startKey: istDateKey(l.startDate), endKey: istDateKey(l.endDate), totalDays: l.totalDays });
  }
  const elByEmployee = new Map<string, { key: string; amount: number }[]>();
  for (const d of elRows as any[]) {
    const k = String(d.teamMemberId);
    if (!elByEmployee.has(k)) elByEmployee.set(k, []);
    elByEmployee.get(k)!.push({ key: istDateKey(d.date), amount: d.amount });
  }
  const reimbursementByEmployee = new Map<string, { amount: number; ids: any[] }>();
  for (const r of reimbursements as any[]) {
    const k = String(r.employeeId);
    const cur = reimbursementByEmployee.get(k) || { amount: 0, ids: [] };
    cur.amount = sumMoney([cur.amount, r.approvedAmount ?? r.totalAmount ?? 0]);
    cur.ids.push(r._id);
    reimbursementByEmployee.set(k, cur);
  }
  const loansByEmployee = new Map<string, any[]>();
  for (const l of loans as any[]) { const k = String(l.employeeId); if (!loansByEmployee.has(k)) loansByEmployee.set(k, []); loansByEmployee.get(k)!.push(l); }
  const previousNetByEmployee = new Map<string, number>();
  for (const p of previousRows as any[]) previousNetByEmployee.set(String(p.employeeId), p.netPay);
  const adjustmentByEmployee = new Map<string, { amount: number; ids: any[] }>();
  for (const a of pendingAdjustments as any[]) {
    const k = String(a.employeeId);
    const signed = a.type === 'reversal' ? -Math.abs(a.amount) : a.amount;
    const cur = adjustmentByEmployee.get(k) || { amount: 0, ids: [] };
    cur.amount = sumMoney([cur.amount, signed]);
    cur.ids.push(a._id);
    adjustmentByEmployee.set(k, cur);
  }
  const slabByRegime = new Map<string, any>();
  for (const s of taxSlabs as any[]) slabByRegime.set(s.regime, s);
  const declarationByEmployee = new Map<string, any>();
  for (const d of taxDeclarations as any[]) declarationByEmployee.set(String(d.employeeId), d);
  const alreadyPaidSet = new Set((alreadyPaidRegular as any[]).map((r) => String(r.employeeId)));
  const hasLockedRegularThisPeriod = ytd.lockedRuns.some((r) => r.runType === 'regular' && r.period === run.period);
  const previousExceptions = new Map<string, any[]>();
  for (const r of previousCalcRows as any[]) previousExceptions.set(String(r.employeeId), (r.exceptions || []).filter((e: any) => e.resolvedAt));

  // ── Variable pay typed in for this run (persisted on the run, so recalculating never loses it).
  const manualByEmployee = new Map<string, { overtimeAmount: number; bonusAmount: number; arrearAmount: number }>();
  for (const m of run.manualInputs || []) manualByEmployee.set(String(m.employeeId), { overtimeAmount: m.overtimeAmount || 0, bonusAmount: m.bonusAmount || 0, arrearAmount: m.arrearAmount || 0 });

  // ── Full & Final: unused-leave encashment (leave types with allowRollover are the closest existing proxy for "encashable").
  const leaveBalanceByEmployee = new Map<string, number>();
  if (isFullAndFinal) {
    const encashableTypes = await LeaveType.find({ workspaceId, allowRollover: true }).select('_id').lean();
    const encashableTypeIds = encashableTypes.map((t: any) => t._id);
    if (encashableTypeIds.length) {
      const balances = await LeaveBalance.find({ workspaceId, teamMemberId: { $in: employeeIds }, leaveTypeId: { $in: encashableTypeIds }, year: periodEnd.getUTCFullYear() }).lean();
      for (const b of balances as any[]) {
        const k = String(b.teamMemberId);
        const remaining = Math.max(0, (b.allocated || 0) + (b.carriedOver || 0) - (b.used || 0));
        leaveBalanceByEmployee.set(k, sumMoney([leaveBalanceByEmployee.get(k) || 0, remaining]));
      }
    }
  }

  const rows: any[] = [];
  let exceptionCount = 0;

  for (const emp of employees as any[]) {
    const key = String(emp._id);
    const salary = salaryByEmployee.get(key);
    const { joinKey, exitKey, isNewJoiner, isExit } = employmentOf(emp, run, window);

    // Working days for THIS person (own shift + holidays) and the part of them they were employed for.
    const off = byMember.get(key) ?? defaultOff;
    const fullKeys = periodWorkingKeys(off);
    const workingDays = fullKeys.length;
    const employedKeys = fullKeys.filter((k) => (!joinKey || k >= joinKey) && (!exitKey || k <= exitKey));
    const proratedDays = (isNewJoiner || isExit) ? employedKeys.length : null;

    const credits = computeDayCredits({
      workingKeys: employedKeys,
      attendance: attendanceByEmployee.get(key) || [],
      leaves: leavesByEmployee.get(key) || [],
      earnedLeaveCover: elByEmployee.get(key) || [],
    });

    const components: EngineComponentRef[] = (salary?.components || []).map((c: any) => {
      const def = componentsById.get(String(c.componentId));
      return {
        componentId: String(c.componentId), code: c.code, name: c.name, category: c.category, amount: c.amount,
        isProRata: def ? def.isProRata : true, isActive: def ? def.isActive && !def.isDeleted : false, isTaxable: def ? def.isTaxable !== false : true,
      };
    });

    const manual = manualByEmployee.get(key) || { overtimeAmount: 0, bonusAmount: 0, arrearAmount: 0 };
    const reimb = reimbursementByEmployee.get(key) || { amount: 0, ids: [] };
    const adj = adjustmentByEmployee.get(key) || { amount: 0, ids: [] };

    // Loans: allocate EXACTLY what will be recovered (EMI-capped, or the whole balance on Full & Final) and remember
    // which loan takes how much, so Lock applies this and nothing else.
    const loanAllocations: { loanId: any; amount: number }[] = [];
    for (const l of loansByEmployee.get(key) || []) {
      const amount = isFullAndFinal ? l.outstandingBalance : Math.min(l.emiAmount, l.outstandingBalance);
      if (amount > 0) loanAllocations.push({ loanId: l._id, amount });
    }
    const loanDeductionAmount = sumMoney(loanAllocations.map((a) => a.amount));

    const skipFixedPay = isOffCycle || (isFullAndFinal && alreadyPaidSet.has(key));

    const leaveEncashmentDays = isFullAndFinal ? (leaveBalanceByEmployee.get(key) || 0) : 0;
    let leaveEncashmentAmount = 0;
    const structuralMonthlyEarnings = sumMoney(components.filter((c) => c.category === 'earning' && c.isActive).map((c) => c.amount));
    if (leaveEncashmentDays > 0) {
      leaveEncashmentAmount = Math.round((structuralMonthlyEarnings / 30) * leaveEncashmentDays * 100) / 100; // monthly earnings / 30 — verify against the workspace's policy
    }

    // ── TDS, by run type
    const declaration = declarationByEmployee.get(key) || null;
    const slab = slabByRegime.get(declaration?.regime || 'new');
    const ytdRow = ytd.byEmployee.get(key);
    const opening = { gross: declaration?.openingGross || 0, tds: sumMoney([declaration?.openingTds || 0, declaration?.previousEmployerTds || 0]) };
    const ytdTaxableGross = sumMoney([ytdRow?.taxableGross || 0, opening.gross]);
    const ytdTdsDeducted = sumMoney([ytdRow?.tds || 0, opening.tds]);
    const taxableStructural = sumMoney(components.filter((c) => c.category === 'earning' && c.isActive && c.isTaxable !== false).map((c) => c.amount));
    const variableTaxable = sumMoney([manual.overtimeAmount, manual.bonusAmount, manual.arrearAmount]);

    const engineBase = {
      components, workingDays, paidDays: credits.paidDays, presentDays: credits.presentDays, paidLeaveDays: credits.paidLeaveDays,
      isNewJoiner, isExit, proratedDays, skipFixedPay,
      overtimeAmount: manual.overtimeAmount, bonusAmount: manual.bonusAmount, arrearAmount: manual.arrearAmount,
      reimbursementAmount: reimb.amount, loanDeductionAmount, adjustmentAmount: adj.amount, leaveEncashmentAmount,
      hasBankInfo: !!salary?.bankAccountNumber, hasSalaryAssigned: !!salary,
      previousNetPay: run.runType === 'regular' && previousNetByEmployee.has(key) ? previousNetByEmployee.get(key) : null,
      runType: run.runType, roundingRule, decimalPlaces,
    };

    let tdsAmount = 0;
    let result = calculateEmployeePayroll({ ...engineBase, tdsAmount: 0 });
    if (slab && (salary || isOffCycle)) {
      if (run.runType === 'regular') {
        tdsAmount = projectMonthlyTds({
          slab, declaration, monthlyGross: sumMoney([taxableStructural, variableTaxable]),
          monthsElapsedInFy: fyMonthIndex, monthsRemainingInFy, ytdTaxableGross, ytdTdsDeducted,
        }).monthlyTds;
      } else if (isOffCycle) {
        // One-off payment: the extra annual tax it causes, collected now.
        const monthsStillToPay = monthsRemainingInFy - (hasLockedRegularThisPeriod ? 1 : 0);
        tdsAmount = projectOneOffTds({
          slab, declaration, baseAnnualGross: ytdTaxableGross + taxableStructural * Math.max(0, monthsStillToPay),
          oneOffAmount: result.taxableGross,
        });
      } else {
        // Full & Final: no future months to spread over — true up to the tax on income actually earned this FY.
        tdsAmount = projectFinalSettlementTds({ slab, declaration, ytdTaxableGross, thisRunTaxableGross: result.taxableGross, ytdTdsDeducted });
      }
      if (tdsAmount > 0) result = calculateEmployeePayroll({ ...engineBase, tdsAmount });
    }

    // Acknowledgements an admin made on warnings before a recalculation survive it.
    const carried = previousExceptions.get(key) || [];
    const exceptions = result.exceptions.map((e) => {
      const prev = e.severity === 'warning' ? carried.find((c: any) => c.code === e.code) : undefined;
      return prev ? { ...e, resolvedAt: prev.resolvedAt, resolutionNote: prev.resolutionNote } : e;
    });

    const waiting = unconfirmed.get(key);
    if (waiting) {
      const prev = carried.find((c: any) => c.code === EXCEPTION_CODES.ATTENDANCE_NEEDS_REVIEW);
      exceptions.push({
        code: EXCEPTION_CODES.ATTENDANCE_NEEDS_REVIEW,
        message: `${waiting} day(s) with no check-out are not counted as present. Set the times in Attendance, then recalculate.`,
        severity: 'warning',
        ...(prev ? { resolvedAt: prev.resolvedAt, resolutionNote: prev.resolutionNote } : {}),
      });
    }

    if (result.status === 'EXCEPTION') exceptionCount++;
    rows.push({
      workspaceId, payrollRunId: run._id, period: run.period,
      employeeId: emp._id, employeeCode: emp.employeeCode, employeeName: emp.name,
      employeeSalaryId: salary?._id || null, salaryStructureId: salary?.salaryStructureId || null,
      isNewJoiner, isExit, proratedDays,
      inputs: {
        workingDays, presentDays: credits.presentDays, paidLeaveDays: credits.paidLeaveDays, lopDays: result.lopDays,
        overtimeHours: 0, overtimeAmount: manual.overtimeAmount, bonusAmount: manual.bonusAmount,
        reimbursementAmount: reimb.amount, loanDeductionAmount, arrearAmount: manual.arrearAmount,
        adjustmentAmount: adj.amount, tdsAmount, leaveEncashmentDays, leaveEncashmentAmount,
        reimbursementExpenseIds: reimb.ids, adjustmentIds: adj.ids, loanAllocations, offDayWorked: credits.offDayWorked,
      },
      earnings: result.earnings, deductions: result.deductions, employerContributions: result.employerContributions,
      grossEarnings: result.grossEarnings, taxableGross: result.taxableGross, totalDeductions: result.totalDeductions,
      employerContribution: result.employerContribution, netPay: result.netPay,
      status: result.status, exceptions, calculationVersion: run.calculationVersion + 1,
    });
  }

  const totals = {
    employeeCount: rows.length,
    grossPayroll: sumMoney(rows.map((r) => r.grossEarnings)),
    netPayroll: sumMoney(rows.map((r) => r.netPay)),
    employerCost: sumMoney(rows.map((r) => r.grossEarnings + r.employerContribution)),
    totalDeductions: sumMoney(rows.map((r) => r.totalDeductions)),
    exceptionCount,
  };
  const settlement = isFullAndFinal ? {
    leaveEncashmentDays: sumMoney(rows.map((r) => r.inputs.leaveEncashmentDays || 0)),
    leaveEncashmentAmount: sumMoney(rows.map((r) => r.inputs.leaveEncashmentAmount || 0)),
    loanRecoveryAmount: sumMoney(rows.map((r) => r.inputs.loanDeductionAmount || 0)),
  } : undefined;
  return { rows, totals, settlement };
}
