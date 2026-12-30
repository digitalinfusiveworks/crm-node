import { Request, Response } from 'express';
import mongoose from 'mongoose';
import TeamMember from '../models/TeamMember';
import PayrollGroup from '../models/PayrollGroup';
import PayrollConfiguration, { computeIsComplete } from '../models/PayrollConfiguration';
import PayrollPeriod from '../models/PayrollPeriod';
import PayrollRun, { IPayrollManualInput } from '../models/PayrollRun';
import PayrollEmployee from '../models/PayrollEmployee';
import PayrollAdjustment, { ADJUSTMENT_TYPES } from '../models/PayrollAdjustment';
import EmployeeSalary from '../models/EmployeeSalary';
import Loan from '../models/Loan';
import LoanRepayment from '../models/LoanRepayment';
import Payslip from '../models/Payslip';
import Expense from '../models/Expense';
import TaxSlab from '../models/TaxSlab';
import TaxDeclaration from '../models/TaxDeclaration';
import BankPayment from '../models/BankPayment';
import PayrollAccountingEntry from '../models/PayrollAccountingEntry';
import { sumMoney } from '../utils/payrollMath';
import {
  currentActor, hasAnotherAdminApprover, isOwnerOrAdmin, resolveActorName, writePayrollAudit,
  mirrorPeriodStatus, loadYtdByEmployee,
} from '../services/payrollHelpers';
import { createWorkspaceActivityNotification, createActivityNotification } from '../services/notificationService';
import { financialYearFor } from '../services/statutoryCalculationService';
import { inTransaction } from '../services/payments/tx';
import { buildPayslipDoc, ytdForPayslip } from '../services/payslipBuilder';
import {
  calculateRunRows, loadEligibleEmployees, resolvePeriodWindow, employmentOf, monthIndexInFy, NoEligibleEmployeesError,
} from '../services/payrollRunCalculator';

// ─── Small shared helpers ────────────────────────────────────────────────

async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  if (await isOwnerOrAdmin(req)) return true;
  res.status(403).json({ message: 'Owner or admin access required' });
  return false;
}

/** Thrown inside Lock/Unlock transactions when what was calculated no longer matches reality; mapped to HTTP 409. */
class PayrollConflictError extends Error {}

const isObjectId = (v: any) => mongoose.Types.ObjectId.isValid(String(v));
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const cleanAmount = (v: any): number | null => {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e9 ? Math.round(n * 100) / 100 : null;
};

const EDITABLE_INPUT_STATUSES = ['DRAFT', 'CALCULATED'];

async function loadRun(req: Request, res: Response, statuses?: string[], verb = 'do that') {
  const workspaceId = (req as any).workspaceId;
  const run = await PayrollRun.findOne({ _id: req.params.id, workspaceId, isDeleted: false });
  if (!run) { res.status(404).json({ message: 'Payroll run not found' }); return null; }
  if (statuses && !statuses.includes(run.status)) {
    res.status(409).json({ message: `Cannot ${verb} from status ${run.status}` });
    return null;
  }
  return run;
}

// ─── Create ──────────────────────────────────────────────────────────────
export async function createPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const { period, payrollGroupId, payrollPeriodId, runType, idempotencyKey, notes } = req.body;

    if (!period || !PERIOD_RE.test(period)) { res.status(400).json({ message: 'period is required, formatted "YYYY-MM"' }); return; }
    // Off-cycle and Full & Final runs need an explicit employee list (and, for F&F, a last working date). Created through
    // this generic route they would silently apply to EVERY employee — leave encashment and full loan recovery included.
    if (runType && runType !== 'regular') {
      res.status(400).json({ message: 'Only regular runs are created here. Use /payroll/runs/off-cycle or /payroll/runs/full-and-final for those.' });
      return;
    }

    const config = await PayrollConfiguration.findOne({ workspaceId }).lean();
    if (!(config && computeIsComplete(config))) {
      res.status(422).json({ message: 'Payroll configuration must be completed before a regular payroll run can be created.' });
      return;
    }

    const actor = currentActor(req);

    if (idempotencyKey) {
      const existing = await PayrollRun.findOne({ workspaceId, idempotencyKey });
      if (existing) { res.status(200).json({ message: 'Payroll run already exists for this idempotency key', run: existing }); return; }
    }

    if (payrollGroupId) {
      const group = isObjectId(payrollGroupId) ? await PayrollGroup.findOne({ _id: payrollGroupId, workspaceId, isDeleted: false }).lean() : null;
      if (!group) { res.status(404).json({ message: 'Payroll group not found' }); return; }
    }

    // Link the calendar entry for this month: an explicit choice must match the run's period and group; otherwise use the matching one if it exists.
    let linkedPeriodId: any = null;
    if (payrollPeriodId) {
      const cal = isObjectId(payrollPeriodId) ? await PayrollPeriod.findOne({ _id: payrollPeriodId, workspaceId, isDeleted: false }).lean() : null;
      if (!cal) { res.status(404).json({ message: 'Payroll calendar entry not found' }); return; }
      if (cal.period !== period) { res.status(400).json({ message: `That calendar entry is for ${cal.period}, but this run is for ${period}.` }); return; }
      if (String(cal.payrollGroupId || '') !== String(payrollGroupId || '')) { res.status(400).json({ message: 'That calendar entry belongs to a different payroll group.' }); return; }
      linkedPeriodId = cal._id;
    } else {
      const cal = await PayrollPeriod.findOne({ workspaceId, period, payrollGroupId: payrollGroupId || null, isDeleted: false }).select('_id').lean();
      linkedPeriodId = cal?._id || null;
    }

    // Variance is judged against the last run that actually went out before this period.
    const previousRun = await PayrollRun.findOne({
      workspaceId, payrollGroupId: payrollGroupId || null, runType: 'regular', isDeleted: false,
      period: { $lt: period }, status: { $in: ['LOCKED', 'PUBLISHED'] },
    }).sort({ period: -1 }).lean();

    const run = await PayrollRun.create({
      workspaceId, period, payrollGroupId: payrollGroupId || null, payrollPeriodId: linkedPeriodId,
      runType: 'regular', idempotencyKey: idempotencyKey || null, notes,
      preparedBy: actor.id, preparedByModel: actor.model,
      previousRunId: previousRun?._id || null,
    });
    await mirrorPeriodStatus(run);

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'CREATE', after: run.toObject(), actorId: actor.id, actorModel: actor.model, actorName });
    await createWorkspaceActivityNotification({ workspaceId: String(workspaceId), event: 'payroll_created', title: 'Payroll run created', message: `Payroll run for ${period} was created.`, link: `/dashboard/payroll/runs/${run._id}` });

    res.status(201).json({ message: 'Payroll run created', run });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A regular payroll run already exists for this period and group' }); return; }
    console.error('[payrollRuns/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Off-cycle / Full & Final creation ──────────────────────────────────
export async function createOffCyclePayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const { period, employeeIds, payrollGroupId, notes } = req.body;

    if (!period || !PERIOD_RE.test(period)) { res.status(400).json({ message: 'period is required, formatted "YYYY-MM"' }); return; }
    if (!Array.isArray(employeeIds) || !employeeIds.length || !employeeIds.every(isObjectId)) {
      res.status(400).json({ message: 'employeeIds (non-empty array) is required — an off-cycle run is always scoped to a specific set of employees (e.g. a bonus run, a correction run)' });
      return;
    }
    const uniqueIds = [...new Set(employeeIds.map(String))];
    const employees = await TeamMember.find({ _id: { $in: uniqueIds }, invitedBy: workspaceId, isDeleted: false }).select('_id').lean();
    if (employees.length !== uniqueIds.length) { res.status(404).json({ message: 'One or more employeeIds were not found in this workspace' }); return; }

    const actor = currentActor(req);
    const run = await PayrollRun.create({
      workspaceId, period, payrollGroupId: payrollGroupId || null, payrollPeriodId: null,
      runType: 'off_cycle', selectedEmployeeIds: uniqueIds, notes,
      preparedBy: actor.id, preparedByModel: actor.model,
    });

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'CREATE_OFF_CYCLE', after: run.toObject(), actorId: actor.id, actorModel: actor.model, actorName });

    res.status(201).json({ message: 'Off-cycle payroll run created — enter the bonus / overtime / arrears for each employee, then calculate', run });
  } catch (err: any) {
    console.error('[payrollRuns/createOffCycle]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function createFullAndFinalPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const { employeeId, period, lastWorkingDate, notes } = req.body;

    if (!employeeId || !isObjectId(employeeId)) { res.status(400).json({ message: 'employeeId is required' }); return; }
    if (!period || !PERIOD_RE.test(period)) { res.status(400).json({ message: 'period is required, formatted "YYYY-MM" — the period this exit settlement is processed in' }); return; }
    if (!lastWorkingDate) { res.status(400).json({ message: 'lastWorkingDate is required' }); return; }
    const lwd = new Date(lastWorkingDate);
    if (Number.isNaN(lwd.getTime())) { res.status(400).json({ message: 'lastWorkingDate is not a valid date' }); return; }

    const employee = await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false }).lean();
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }
    const existing = await PayrollRun.findOne({ workspaceId, isDeleted: false, runType: 'full_and_final', selectedEmployeeIds: employee._id }).select('_id period').lean();
    if (existing) { res.status(409).json({ message: `${employee.name} already has a Full & Final settlement run (${existing.period}).` }); return; }

    const actor = currentActor(req);
    const run = await PayrollRun.create({
      workspaceId, period, payrollGroupId: null, payrollPeriodId: null,
      runType: 'full_and_final', selectedEmployeeIds: [employeeId], notes,
      settlement: { lastWorkingDate: lwd, leaveEncashmentDays: 0, leaveEncashmentAmount: 0, loanRecoveryAmount: 0 },
      preparedBy: actor.id, preparedByModel: actor.model,
    });

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'CREATE_FULL_AND_FINAL', after: run.toObject(), actorId: actor.id, actorModel: actor.model, actorName });

    res.status(201).json({ message: 'Full & Final settlement run created — calculate it to compute the final salary, leave encashment and full loan recovery', run });
  } catch (err: any) {
    console.error('[payrollRuns/createFullAndFinal]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Read ────────────────────────────────────────────────────────────────
export async function listPayrollRuns(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const { status, period, payrollGroupId } = req.query;
    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (status) filter.status = status;
    if (period) filter.period = period;
    if (payrollGroupId) filter.payrollGroupId = payrollGroupId;
    const runs = await PayrollRun.find(filter).sort({ period: -1, createdAt: -1 }).lean();
    res.json({ runs });
  } catch (err: any) {
    console.error('[payrollRuns/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await PayrollRun.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).lean();
    if (!run) { res.status(404).json({ message: 'Payroll run not found' }); return; }
    res.json({ run });
  } catch (err: any) {
    console.error('[payrollRuns/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listPayrollRunEmployees(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const { status, q, page = '1', pageSize = '50', withExceptions } = req.query;
    const filter: Record<string, any> = { workspaceId, payrollRunId: req.params.id };
    if (status) filter.status = status;
    if (q) filter.employeeName = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    if (withExceptions === 'true') filter['exceptions.0'] = { $exists: true };

    const p = Math.max(1, parseInt(String(page), 10) || 1);
    const size = Math.min(200, Math.max(1, parseInt(String(pageSize), 10) || 50));

    const [rows, total] = await Promise.all([
      PayrollEmployee.find(filter).sort({ employeeName: 1 }).skip((p - 1) * size).limit(size).lean(),
      PayrollEmployee.countDocuments(filter),
    ]);
    res.json({ employees: rows, total, page: p, pageSize: size });
  } catch (err: any) {
    console.error('[payrollRuns/listEmployees]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Pre-flight: "can this run go through?" before anyone clicks Calculate ─
type Check = { code: string; severity: 'blocking' | 'warning' | 'info'; message: string };

export async function getPayrollRunPreflight(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res);
    if (!run) return;

    const [config, window] = await Promise.all([PayrollConfiguration.findOne({ workspaceId }).lean(), resolvePeriodWindow(workspaceId, run)]);
    const { employees, excluded, settledViaFnf } = await loadEligibleEmployees(workspaceId, run, window);
    const ids = [...employees, ...excluded.map((x) => x.employee)].map((e: any) => e._id);

    const salaries = await EmployeeSalary.find({
      workspaceId, employeeId: { $in: ids }, status: { $in: ['active', 'superseded'] }, effectiveFrom: { $lte: window.end },
      $or: [{ effectiveTo: null }, { effectiveTo: { $gte: window.start } }],
    }).select('+bankAccountNumber employeeId').sort({ effectiveFrom: -1 }).lean();
    const salaryByEmployee = new Map<string, any>();
    for (const s of salaries as any[]) if (!salaryByEmployee.has(String(s.employeeId))) salaryByEmployee.set(String(s.employeeId), s);
    const manualByEmployee = new Map((run.manualInputs || []).map((m) => [String(m.employeeId), m]));

    const shape = (e: any, extra: Record<string, any> = {}) => {
      const salary = salaryByEmployee.get(String(e._id));
      const emp = employmentOf(e, run, window);
      const m = manualByEmployee.get(String(e._id));
      return {
        employeeId: e._id, name: e.name, employeeCode: e.employeeCode || null,
        hasSalary: !!salary, hasBank: !!salary?.bankAccountNumber, isNewJoiner: emp.isNewJoiner, isExit: emp.isExit,
        manual: { overtimeAmount: m?.overtimeAmount || 0, bonusAmount: m?.bonusAmount || 0, arrearAmount: m?.arrearAmount || 0, note: m?.note || '' },
        ...extra,
      };
    };
    const eligibleRows = employees.map((e: any) => shape(e));
    const excludedRows = excluded.map((x) => shape(x.employee, { excluded: true, exclusionReason: x.reason || '' }));

    const checks: Check[] = [];
    const isOffCycle = run.runType === 'off_cycle';
    if (!(config && computeIsComplete(config))) checks.push({ code: 'CONFIG_INCOMPLETE', severity: 'blocking', message: 'Payroll configuration is incomplete (legal entity name, currency and frequency are required).' });
    if (!employees.length) checks.push({ code: 'NO_ELIGIBLE_EMPLOYEES', severity: 'blocking', message: 'Nobody is eligible for this run. Check the payroll group, the employee list, and exclusions.' });

    const missingSalary = eligibleRows.filter((r) => !r.hasSalary);
    if (missingSalary.length && !isOffCycle) {
      checks.push({ code: 'MISSING_SALARY', severity: 'blocking', message: `${missingSalary.length} employee(s) have no salary in force for this period: ${missingSalary.slice(0, 5).map((r) => r.name).join(', ')}${missingSalary.length > 5 ? '…' : ''}. Assign a salary or exclude them from this run.` });
    }
    const missingBank = eligibleRows.filter((r) => r.hasSalary && !r.hasBank);
    if (missingBank.length) checks.push({ code: 'MISSING_BANK', severity: 'warning', message: `${missingBank.length} employee(s) have no bank account on file (they can't be in the bank file): ${missingBank.slice(0, 5).map((r) => r.name).join(', ')}${missingBank.length > 5 ? '…' : ''}.` });

    // TDS depends on the tax slabs of this financial year.
    const fy = financialYearFor(run.period, config?.financialYearStartMonth || 4);
    const slabs = await TaxSlab.find({ workspaceId, financialYear: fy, isActive: true, isDeleted: false }).lean();
    if (!slabs.length) checks.push({ code: 'TAX_SLABS_MISSING', severity: 'warning', message: `No income-tax slabs are configured for FY ${fy}, so TDS will be 0 for everyone. Seed them on the Statutory Rules page.` });
    else {
      if (slabs.some((s: any) => !s.isVerified)) checks.push({ code: 'TAX_SLABS_UNVERIFIED', severity: 'info', message: `The FY ${fy} tax slabs are unverified defaults. Have them checked and marked verified.` });
      const startYear = parseInt(fy.split('-')[0], 10);
      if (startYear >= 2025 && slabs.some((s: any) => s.regime === 'new' && !(s.rebateThreshold > 0))) {
        checks.push({ code: 'TAX_SLAB_NO_REBATE', severity: 'warning', message: `The FY ${fy} new-regime slab has no Section 87A rebate, so TDS will be over-deducted for employees up to ~₹12.75L. Refresh the defaults on the Statutory Rules page.` });
      }
    }

    // First payroll in this system part-way through a financial year: pay already processed earlier in the year is unknown,
    // so TDS is projected from too few months and under-deducted unless opening balances are entered.
    const fyMonth = monthIndexInFy(run.period, config?.financialYearStartMonth || 4);
    if (run.runType === 'regular' && fyMonth > 1 && eligibleRows.length) {
      const [py, pm] = run.period.split('-').map(Number);
      const fyStartMonth = config?.financialYearStartMonth || 4;
      const fyStartPeriod = `${pm >= fyStartMonth ? py : py - 1}-${String(fyStartMonth).padStart(2, '0')}`;
      const { lockedRuns } = await loadYtdByEmployee(workspaceId, [], fyStartPeriod, run.period, run._id);
      if (!lockedRuns.length) {
        const decls = await TaxDeclaration.find({ workspaceId, employeeId: { $in: employees.map((e: any) => e._id) }, financialYear: fy, openingGross: { $gt: 0 } }).select('employeeId').lean();
        if (decls.length < employees.length) {
          checks.push({ code: 'MID_YEAR_START', severity: 'warning', message: `This is the first payroll run in FY ${fy} (month ${fyMonth} of 12), so pay processed earlier this year isn't known and TDS will be under-deducted. Enter each employee's opening gross and TDS on the Tax Declarations page.` });
        }
      }
    }
    if (run.inputsChangedAfterCalculation) checks.push({ code: 'STALE_INPUTS', severity: 'warning', message: 'Inputs or exclusions changed since the last calculation — recalculate before submitting for review.' });
    if (isOffCycle) {
      const nothing = eligibleRows.filter((r) => !(r.manual.overtimeAmount || r.manual.bonusAmount || r.manual.arrearAmount));
      if (nothing.length) checks.push({ code: 'NO_VARIABLE_PAY', severity: 'warning', message: `${nothing.length} employee(s) have no bonus / overtime / arrears entered — unless they have reimbursements or adjustments waiting, they'll have nothing to be paid.` });
    }
    if (settledViaFnf.length) checks.push({ code: 'SETTLED_VIA_FNF', severity: 'info', message: `${settledViaFnf.map((e: any) => e.name).join(', ')} ${settledViaFnf.length > 1 ? 'are' : 'is'} left out because a Full & Final settlement covers them.` });
    if (excludedRows.length) checks.push({ code: 'EXCLUDED', severity: 'info', message: `${excludedRows.length} employee(s) are excluded from this run.` });
    const joiners = eligibleRows.filter((r) => r.isNewJoiner).length;
    const exits = eligibleRows.filter((r) => r.isExit).length;
    if (joiners) checks.push({ code: 'NEW_JOINERS', severity: 'info', message: `${joiners} new joiner(s) will be pro-rated from their joining date.` });
    if (exits && run.runType === 'regular') checks.push({ code: 'EXITS_IN_REGULAR_RUN', severity: 'warning', message: `${exits} employee(s) left during this period. Settle them through a Full & Final run instead.` });

    res.json({
      ready: !checks.some((c) => c.severity === 'blocking'),
      period: run.period, runType: run.runType, window: { from: window.startKey, to: window.endKey },
      summary: { eligible: eligibleRows.length, excluded: excludedRows.length, missingSalary: missingSalary.length, missingBank: missingBank.length, newJoiners: joiners, exits },
      checks, employees: eligibleRows, excluded: excludedRows,
    });
  } catch (err: any) {
    console.error('[payrollRuns/preflight]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Variable pay inputs (overtime / bonus / arrears) ────────────────────
export async function updatePayrollRunInputs(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, EDITABLE_INPUT_STATUSES, 'edit inputs');
    if (!run) return;

    const inputs = req.body?.inputs;
    if (!Array.isArray(inputs)) { res.status(400).json({ message: 'inputs (array of { employeeId, overtimeAmount, bonusAmount, arrearAmount, note }) is required' }); return; }
    if (!inputs.every((i: any) => i && isObjectId(i.employeeId))) { res.status(400).json({ message: 'Every input needs a valid employeeId' }); return; }

    const ids = [...new Set(inputs.map((i: any) => String(i.employeeId)))];
    const found = await TeamMember.find({ _id: { $in: ids }, invitedBy: workspaceId, isDeleted: false }).select('_id').lean();
    if (found.length !== ids.length) { res.status(404).json({ message: 'One or more employees were not found in this workspace' }); return; }

    const next = new Map<string, IPayrollManualInput>((run.manualInputs || []).map((m) => [String(m.employeeId), m]));
    for (const i of inputs) {
      const ot = cleanAmount(i.overtimeAmount); const bonus = cleanAmount(i.bonusAmount); const arrear = cleanAmount(i.arrearAmount);
      if (ot === null || bonus === null || arrear === null) { res.status(400).json({ message: 'Amounts must be numbers of 0 or more (use an adjustment for a deduction)' }); return; }
      const note = i.note ? String(i.note).trim().slice(0, 300) : undefined;
      if (!ot && !bonus && !arrear && !note) next.delete(String(i.employeeId));
      else next.set(String(i.employeeId), { employeeId: i.employeeId, overtimeAmount: ot, bonusAmount: bonus, arrearAmount: arrear, note } as IPayrollManualInput);
    }

    run.manualInputs = [...next.values()] as any;
    if (run.calculationVersion > 0) run.inputsChangedAfterCalculation = true;
    await run.save();

    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'UPDATE_INPUTS', after: { employees: ids.length }, actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.json({ message: 'Inputs saved', run });
  } catch (err: any) {
    console.error('[payrollRuns/updateInputs]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Exclusions: leave someone out of THIS run ───────────────────────────
export async function updatePayrollRunExclusions(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, EDITABLE_INPUT_STATUSES, 'change exclusions');
    if (!run) return;

    const raw: { employeeId: any; reason?: string }[] = Array.isArray(req.body?.exclusions)
      ? req.body.exclusions
      : Array.isArray(req.body?.employeeIds) ? req.body.employeeIds.map((employeeId: any) => ({ employeeId, reason: req.body.reason })) : null as any;
    if (!raw || !raw.every((x) => x && isObjectId(x.employeeId))) { res.status(400).json({ message: 'exclusions (array of { employeeId, reason }) or employeeIds is required' }); return; }

    const ids = [...new Set(raw.map((x) => String(x.employeeId)))];
    const found = ids.length ? await TeamMember.find({ _id: { $in: ids }, invitedBy: workspaceId, isDeleted: false }).select('_id').lean() : [];
    if (found.length !== ids.length) { res.status(404).json({ message: 'One or more employees were not found in this workspace' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const prior = new Map((run.exclusions || []).map((x) => [String(x.employeeId), x]));
    run.exclusions = ids.map((id) => {
      const given = raw.find((x) => String(x.employeeId) === id);
      const kept = prior.get(id);
      return kept && !given?.reason ? kept : { employeeId: id, reason: given?.reason ? String(given.reason).trim().slice(0, 300) : undefined, at: new Date(), byId: actor.id, byName: actorName };
    }) as any;
    if (run.calculationVersion > 0) run.inputsChangedAfterCalculation = true;
    await run.save();

    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'UPDATE_EXCLUSIONS', after: { excluded: ids.length }, actorId: actor.id, actorModel: actor.model, actorName });
    res.json({ message: 'Exclusions saved', run });
  } catch (err: any) {
    console.error('[payrollRuns/updateExclusions]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Acknowledge a warning on an employee row ─────────────────────────────
export async function acknowledgePayrollException(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['CALCULATED', 'UNDER_REVIEW'], 'acknowledge a warning');
    if (!run) return;
    const note = String(req.body?.note || '').trim();
    if (!note) { res.status(400).json({ message: 'A note explaining why this is fine is required' }); return; }

    const row = await PayrollEmployee.findOne({ _id: req.params.rowId, workspaceId, payrollRunId: run._id });
    if (!row) { res.status(404).json({ message: 'Employee row not found in this run' }); return; }
    const matching = row.exceptions.filter((e: any) => e.code === req.params.code);
    if (!matching.length) { res.status(404).json({ message: 'That exception is not on this employee' }); return; }
    if (matching.some((e: any) => e.severity === 'blocking')) {
      res.status(422).json({ message: 'Blocking exceptions can\'t be waved through. Fix the underlying data and recalculate, or exclude the employee from this run.' });
      return;
    }
    const now = new Date();
    for (const e of matching) { e.resolvedAt = now; e.resolutionNote = note; }
    await row.save();

    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'ACKNOWLEDGE_EXCEPTION', reason: `${row.employeeName}: ${req.params.code} — ${note}`, actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.json({ message: 'Warning acknowledged', employee: row });
  } catch (err: any) {
    console.error('[payrollRuns/acknowledge]', err);
    res.status(500).json({ message: 'Server error' });
  }
}


// ─── Calculate (deterministic, idempotent, double-click safe) ───────────
export async function calculatePayrollRun(req: Request, res: Response): Promise<void> {
  let claimedId: any = null;
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;

    // Claim the run atomically so a double-clicked Calculate (or two admins) can't interleave delete/insert passes.
    const run = await PayrollRun.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: false, status: { $in: ['DRAFT', 'CALCULATED'] }, calculating: { $ne: true } },
      { $set: { calculating: true } }, { returnDocument: 'after' },
    );
    if (!run) {
      const existing = await PayrollRun.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).lean();
      if (!existing) res.status(404).json({ message: 'Payroll run not found' });
      else if (existing.calculating) res.status(409).json({ message: 'This run is already being calculated — wait a moment and refresh.' });
      else res.status(409).json({ message: `Cannot calculate a payroll run in status ${existing.status}` });
      return;
    }
    claimedId = run._id;

    // Backwards compatible: an older client may still send { manualInputs: { [employeeId]: {...} } } — store it on the run.
    const legacy = req.body?.manualInputs;
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
      const next = new Map<string, IPayrollManualInput>((run.manualInputs || []).map((m) => [String(m.employeeId), m]));
      for (const [empId, v] of Object.entries<any>(legacy)) {
        if (!isObjectId(empId) || !v) continue;
        const ot = cleanAmount(v.overtimeAmount); const bonus = cleanAmount(v.bonusAmount); const arrear = cleanAmount(v.arrearAmount);
        if (ot === null || bonus === null || arrear === null) continue;
        if (!ot && !bonus && !arrear) next.delete(empId);
        else next.set(empId, { employeeId: empId as any, overtimeAmount: ot, bonusAmount: bonus, arrearAmount: arrear, note: v.note });
      }
      run.manualInputs = [...next.values()] as any;
      await run.save();
    }

    const calc = await calculateRunRows(run);

    const now = new Date();
    const set: Record<string, any> = {
      status: 'CALCULATED', calculatedAt: now, calculationVersion: run.calculationVersion + 1,
      totals: calc.totals, inputsChangedAfterCalculation: false, calculating: false,
    };
    if (calc.settlement) {
      set['settlement.leaveEncashmentDays'] = calc.settlement.leaveEncashmentDays;
      set['settlement.leaveEncashmentAmount'] = calc.settlement.leaveEncashmentAmount;
      set['settlement.loanRecoveryAmount'] = calc.settlement.loanRecoveryAmount;
    }
    // Replace the run's rows in ONE transaction: a failure can never leave a run with its rows deleted and nothing inserted.
    await inTransaction(async (session) => {
      await PayrollEmployee.deleteMany({ workspaceId, payrollRunId: run._id }, { session });
      await PayrollEmployee.insertMany(calc.rows, { session });
      await PayrollRun.updateOne({ _id: run._id }, { $set: set }, { session });
    });
    claimedId = null;

    const fresh = await PayrollRun.findById(run._id);
    await mirrorPeriodStatus(fresh as any);
    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'CALCULATE', after: calc.totals, actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });

    res.json({ message: 'Payroll calculated', run: fresh });
  } catch (err: any) {
    if (err instanceof NoEligibleEmployeesError) { res.status(422).json({ message: err.message }); }
    else { console.error('[payrollRuns/calculate]', err); res.status(500).json({ message: 'Server error' }); }
  } finally {
    if (claimedId) await PayrollRun.updateOne({ _id: claimedId }, { $set: { calculating: false } }).catch(() => undefined);
  }
}

// ─── Validate — read-only re-check that no blocking exceptions remain ────
export async function validatePayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await PayrollRun.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).lean();
    if (!run) { res.status(404).json({ message: 'Payroll run not found' }); return; }
    if (!['CALCULATED', 'UNDER_REVIEW'].includes(run.status)) {
      res.status(409).json({ message: `Run must be calculated first (currently ${run.status})` });
      return;
    }
    const [blockingCount, unresolvedWarnings] = await Promise.all([
      PayrollEmployee.countDocuments({ workspaceId, payrollRunId: run._id, status: 'EXCEPTION' }),
      PayrollEmployee.countDocuments({ workspaceId, payrollRunId: run._id, exceptions: { $elemMatch: { severity: 'warning', resolvedAt: null } } }),
    ]);
    res.json({
      valid: blockingCount === 0 && !run.inputsChangedAfterCalculation,
      blockingExceptionCount: blockingCount, unresolvedWarningCount: unresolvedWarnings,
      staleInputs: !!run.inputsChangedAfterCalculation, totals: run.totals,
    });
  } catch (err: any) {
    console.error('[payrollRuns/validate]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Submit for review ───────────────────────────────────────────────────
export async function submitPayrollRunForReview(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['CALCULATED'], 'submit for review');
    if (!run) return;
    if (run.inputsChangedAfterCalculation) {
      res.status(409).json({ message: 'Inputs or exclusions changed since the last calculation. Recalculate before submitting for review.' });
      return;
    }

    const blockingCount = await PayrollEmployee.countDocuments({ workspaceId, payrollRunId: run._id, status: 'EXCEPTION' });
    if (blockingCount > 0) {
      res.status(422).json({ message: `${blockingCount} employee(s) still have blocking exceptions. Resolve them before submitting for review.` });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    run.status = 'UNDER_REVIEW';
    run.submittedForReviewAt = new Date();
    run.approvals.push({ action: 'SUBMITTED_FOR_REVIEW', at: new Date(), actorId: actor.id, actorModel: actor.model, actorName, payrollVersion: run.calculationVersion });
    await run.save();
    await mirrorPeriodStatus(run);

    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'SUBMIT_FOR_REVIEW', actorId: actor.id, actorModel: actor.model, actorName });
    await createWorkspaceActivityNotification({ workspaceId: String(workspaceId), event: 'payroll_submitted', title: 'Payroll submitted for review', message: `Payroll run for ${run.period} is awaiting approval.`, link: `/dashboard/payroll/runs/${run._id}` });

    res.json({ message: 'Submitted for review', run });
  } catch (err: any) {
    console.error('[payrollRuns/submitForReview]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Approve (maker-checker) ─────────────────────────────────────────────
export async function approvePayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['UNDER_REVIEW'], 'approve');
    if (!run) return;

    const actor = currentActor(req);
    // Maker-checker: the preparer can't approve their own run - UNLESS they are the workspace owner and nobody
    // else (no other active Admin) exists who could. Otherwise a one-person workspace could never finish a run.
    // The exception is stamped on the approval trail and audit log so it is always visible.
    let selfApprovedNote: string | null = null;
    if (String(run.preparedBy) === String(actor.id)) {
      const soleApprover = actor.model === 'User' && !(await hasAnotherAdminApprover(workspaceId, actor.id));
      if (!soleApprover) {
        res.status(403).json({ message: 'The person who prepared this payroll run cannot also approve it (segregation of duties). Ask another Admin to approve it.' });
        return;
      }
      selfApprovedNote = 'Self-approved by the workspace owner: no other Admin is available to act as approver.';
    }

    const actorName = await resolveActorName(actor.id, actor.model);
    const approvalComments = [req.body?.comments, selfApprovedNote].filter(Boolean).join(' — ') || undefined;
    run.status = 'APPROVED';
    run.approvedAt = new Date();
    run.approvals.push({ action: 'APPROVED', at: new Date(), actorId: actor.id, actorModel: actor.model, actorName, payrollVersion: run.calculationVersion, comments: approvalComments });
    await run.save();
    await mirrorPeriodStatus(run);

    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: selfApprovedNote ? 'APPROVE_SELF' : 'APPROVE', reason: approvalComments, actorId: actor.id, actorModel: actor.model, actorName });
    await createWorkspaceActivityNotification({ workspaceId: String(workspaceId), event: 'payroll_approved', title: 'Payroll approved', message: `Payroll run for ${run.period} was approved.`, link: `/dashboard/payroll/runs/${run._id}` });

    res.json({ message: 'Payroll run approved', run });
  } catch (err: any) {
    console.error('[payrollRuns/approve]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function rejectPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['UNDER_REVIEW'], 'reject');
    if (!run) return;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    run.status = 'CALCULATED'; // sent back for correction/recalculation
    run.approvals.push({ action: 'REJECTED', at: new Date(), actorId: actor.id, actorModel: actor.model, actorName, payrollVersion: run.calculationVersion, comments: req.body?.comments });
    await run.save();
    await mirrorPeriodStatus(run);

    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'REJECT', reason: req.body?.comments, actorId: actor.id, actorModel: actor.model, actorName });
    res.json({ message: 'Payroll run sent back for correction', run });
  } catch (err: any) {
    console.error('[payrollRuns/reject]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** APPROVED -> CALCULATED. Nothing irreversible has happened before Lock, so an approved run can be sent back to be changed. */
export async function reopenPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) { res.status(400).json({ message: 'A reason is required to reopen an approved payroll run' }); return; }
    const run = await loadRun(req, res, ['APPROVED'], 'reopen');
    if (!run) return;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    run.status = 'CALCULATED';
    run.approvedAt = null;
    run.approvals.push({ action: 'REOPENED', at: new Date(), actorId: actor.id, actorModel: actor.model, actorName, payrollVersion: run.calculationVersion, comments: reason });
    await run.save();
    await mirrorPeriodStatus(run);

    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'REOPEN', reason, actorId: actor.id, actorModel: actor.model, actorName });
    res.json({ message: 'Payroll run reopened — you can change inputs and recalculate', run });
  } catch (err: any) {
    console.error('[payrollRuns/reopen]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Lock — ONE transaction: adjustments, reimbursements, loans, payslips, run state ───
export async function lockPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['APPROVED'], 'lock');
    if (!run) return;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const rows: any[] = await PayrollEmployee.find({ workspaceId, payrollRunId: run._id }).lean();
    if (!rows.length) { res.status(409).json({ message: 'This run has no calculated employees' }); return; }

    // Everything that needs no transaction is prepared up front.
    const config = await PayrollConfiguration.findOne({ workspaceId }).lean();
    const fyStartMonth = config?.financialYearStartMonth || 4;
    const [py, pm] = run.period.split('-').map(Number);
    const fyStartPeriod = `${pm >= fyStartMonth ? py : py - 1}-${String(fyStartMonth).padStart(2, '0')}`;
    const financialYear = financialYearFor(run.period, fyStartMonth);
    const employeeIds = rows.map((r) => r.employeeId);
    const [infos, ytd, declarations, existingSlips] = await Promise.all([
      TeamMember.find({ _id: { $in: employeeIds } }).select('name employeeCode department designation joiningDate').populate('department designation', 'name').lean(),
      loadYtdByEmployee(workspaceId, employeeIds, fyStartPeriod, run.period, run._id),
      TaxDeclaration.find({ workspaceId, employeeId: { $in: employeeIds }, financialYear }).select('employeeId openingGross openingTds previousEmployerTds').lean(),
      Payslip.find({ payrollEmployeeId: { $in: rows.map((r) => r._id) } }).select('payrollEmployeeId').lean(),
    ]);
    const infoById = new Map((infos as any[]).map((i) => [String(i._id), i]));
    const openingById = new Map((declarations as any[]).map((d) => [String(d.employeeId), { gross: d.openingGross || 0, tds: sumMoney([d.openingTds || 0, d.previousEmployerTds || 0]) }]));
    const hasSlip = new Set((existingSlips as any[]).map((p) => String(p.payrollEmployeeId)));

    const adjustmentIds = [...new Set(rows.flatMap((r) => (r.inputs?.adjustmentIds || []).map(String)))];
    const expenseIds = [...new Set(rows.flatMap((r) => (r.inputs?.reimbursementExpenseIds || []).map(String)))];
    const now = new Date();

    // Fail fast, BEFORE any write: if anything this run counted has changed since Calculate (an adjustment cancelled, a claim
    // paid elsewhere, a loan closed), refuse now. The transaction below also guards against a change racing in during Lock, but
    // on a server without transactions (a local standalone mongod) this check is what keeps a conflicting Lock from half-applying.
    const allocByLoan = new Map<string, number>();
    for (const r of rows) for (const a of (r.inputs?.loanAllocations || [])) allocByLoan.set(String(a.loanId), sumMoney([allocByLoan.get(String(a.loanId)) || 0, a.amount]));
    const [stillPendingAdj, stillUnpaidExp, loansNow] = await Promise.all([
      adjustmentIds.length ? PayrollAdjustment.countDocuments({ _id: { $in: adjustmentIds }, workspaceId, status: 'pending' }) : Promise.resolve(0),
      expenseIds.length ? Expense.countDocuments({ _id: { $in: expenseIds }, workspaceId, status: 'APPROVED', paymentStatus: { $in: ['PENDING', 'NOT_APPLICABLE'] } }) : Promise.resolve(0),
      allocByLoan.size ? Loan.find({ _id: { $in: [...allocByLoan.keys()] }, workspaceId }).select('status outstandingBalance').lean() : Promise.resolve([] as any[]),
    ]);
    if (stillPendingAdj !== adjustmentIds.length) throw new PayrollConflictError('An adjustment included in this run was cancelled or already applied elsewhere since it was calculated. Reopen the run and recalculate.');
    if (stillUnpaidExp !== expenseIds.length) throw new PayrollConflictError('A reimbursement included in this run was already paid elsewhere since it was calculated. Reopen the run and recalculate.');
    for (const [loanId, amount] of allocByLoan) {
      const loan: any = (loansNow as any[]).find((l) => String(l._id) === loanId);
      if (!loan || loan.status !== 'active' || loan.outstandingBalance + 0.001 < amount) throw new PayrollConflictError('A loan recovered in this run changed since it was calculated. Reopen the run and recalculate.');
    }

    await inTransaction(async (session) => {
      // 0) Claim the transition first: if two people press Lock at once, exactly one proceeds.
      const claim = await PayrollRun.updateOne(
        { _id: run._id, workspaceId, status: 'APPROVED' },
        { $set: { status: 'LOCKED', lockedAt: now, paymentStatus: 'UNPAID', paidAt: null },
          $push: { approvals: { action: 'LOCKED', at: now, actorId: actor.id, actorModel: actor.model, actorName, payrollVersion: run.calculationVersion } } },
        { session },
      );
      if (!claim.matchedCount) throw new PayrollConflictError('This run is no longer waiting to be locked.');

      // 1) Consume exactly the adjustments this run's rows included — never ones created after Calculate.
      if (adjustmentIds.length) {
        const r = await PayrollAdjustment.updateMany({ _id: { $in: adjustmentIds }, workspaceId, status: 'pending' }, { $set: { status: 'applied', appliedInRunId: run._id } }, { session });
        if (r.modifiedCount !== adjustmentIds.length) throw new PayrollConflictError('An adjustment included in this run was cancelled or already applied elsewhere since it was calculated. Reopen the run and recalculate.');
      }

      // 2) Mark the reimbursed claims paid (remembering what they were, so Unlock can restore them).
      if (expenseIds.length) {
        const r = await Expense.updateMany(
          { _id: { $in: expenseIds }, workspaceId, status: 'APPROVED', paymentStatus: { $in: ['PENDING', 'NOT_APPLICABLE'] } },
          [{ $set: {
            payrollPrevPaymentStatus: '$paymentStatus', payrollPrevAccountingStatus: '$accountingStatus',
            paymentStatus: 'PAID', paymentDate: now, paymentReference: `PAYROLL-${run.period}-${String(run._id).slice(-6)}`,
            accountingStatus: 'RECORDED', payrollRunId: run._id,
          } }],
          { session, updatePipeline: true },
        );
        if (r.modifiedCount !== expenseIds.length) throw new PayrollConflictError('A reimbursement included in this run was already paid elsewhere since it was calculated. Reopen the run and recalculate.');
      }

      // 3) Recover loans exactly as allocated at calculation time.
      for (const row of rows) {
        let allocations: { loanId: any; amount: number }[] = row.inputs?.loanAllocations || [];
        if (!allocations.length && (row.inputs?.loanDeductionAmount || 0) > 0) {
          // Row calculated before allocations were recorded: derive them the way they were derived then.
          const empLoans: any[] = await Loan.find({ workspaceId, employeeId: row.employeeId, status: 'active' }).sort({ createdAt: 1 }).session(session || null);
          let left = row.inputs.loanDeductionAmount;
          allocations = [];
          for (const l of empLoans) {
            if (left <= 0) break;
            const cap = run.runType === 'full_and_final' ? l.outstandingBalance : l.emiAmount;
            const amt = Math.min(cap, l.outstandingBalance, left);
            if (amt > 0) { allocations.push({ loanId: l._id, amount: amt }); left -= amt; }
          }
        }
        for (const a of allocations) {
          const loan: any = await Loan.findOne({ _id: a.loanId, workspaceId }).session(session || null);
          if (!loan || loan.status !== 'active' || loan.outstandingBalance + 0.001 < a.amount) {
            throw new PayrollConflictError(`A loan recovered for ${row.employeeName} changed since this run was calculated. Reopen the run and recalculate.`);
          }
          loan.outstandingBalance = Math.max(0, sumMoney([loan.outstandingBalance, -a.amount]));
          if (loan.outstandingBalance === 0) loan.status = 'closed';
          await loan.save({ session });
          await LoanRepayment.create([{ workspaceId, loanId: loan._id, employeeId: row.employeeId, payrollRunId: run._id, amount: a.amount, balanceAfter: loan.outstandingBalance }], { session });
        }
      }

      // 4) Payslips (idempotent: one per payroll-employee row).
      const docs = rows.filter((r) => !hasSlip.has(String(r._id))).map((row) => buildPayslipDoc({
        run, row, employee: infoById.get(String(row.employeeId)),
        ytd: ytdForPayslip(ytd.byEmployee.get(String(row.employeeId)), row, openingById.get(String(row.employeeId))),
      }));
      if (docs.length) await Payslip.insertMany(docs, { session });
    });

    await mirrorPeriodStatus({ ...run.toObject(), status: 'LOCKED' } as any);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'LOCK', actorId: actor.id, actorModel: actor.model, actorName });
    await createWorkspaceActivityNotification({ workspaceId: String(workspaceId), event: 'payroll_locked', title: 'Payroll locked', message: `Payroll run for ${run.period} is locked and payslips have been generated.`, link: `/dashboard/payroll/runs/${run._id}` });

    res.json({ message: 'Payroll run locked and payslips generated', run: await PayrollRun.findById(run._id) });
  } catch (err: any) {
    if (err instanceof PayrollConflictError) { res.status(409).json({ message: err.message }); return; }
    if (err?.code === 11000) { res.status(409).json({ message: 'A payslip number for this run already exists. Open the Payslips page to review before trying again.' }); return; }
    console.error('[payrollRuns/lock]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Unlock — really undoes Lock (loans, adjustments, reimbursements, payslips, exports) ───
export async function unlockPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) { res.status(400).json({ message: 'A reason is required to unlock a payroll run' }); return; }

    const run = await loadRun(req, res, ['LOCKED'], 'unlock');
    if (!run) return;
    if (run.publishedAt) {
      res.status(409).json({ message: 'This run has already been published and cannot be unlocked — use an adjustment or off-cycle run instead.' });
      return;
    }
    if (await Payslip.exists({ workspaceId, payrollRunId: run._id, status: 'PUBLISHED' })) {
      res.status(409).json({ message: 'Some payslips from this run were already published to employees, so it cannot be unlocked — use an adjustment instead.' });
      return;
    }
    const banks = await BankPayment.find({ workspaceId, payrollRunId: run._id }).select('lines.status').lean();
    if (banks.some((b: any) => (b.lines || []).some((l: any) => l.status === 'paid')) || run.paymentStatus !== 'UNPAID') {
      res.status(409).json({ message: 'Salary payments for this run have already been recorded as paid, so it cannot be unlocked.' });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    await inTransaction(async (session) => {
      const claim = await PayrollRun.updateOne(
        { _id: run._id, workspaceId, status: 'LOCKED' },
        { $set: { status: 'APPROVED', lockedAt: null, paymentStatus: 'UNPAID', paidAt: null },
          $push: { approvals: { action: 'UNLOCKED', at: new Date(), actorId: actor.id, actorModel: actor.model, actorName, payrollVersion: run.calculationVersion, comments: reason } } },
        { session },
      );
      if (!claim.matchedCount) throw new PayrollConflictError('This run is no longer locked.');

      // Give back the loan balances taken at Lock.
      const repayments: any[] = await LoanRepayment.find({ payrollRunId: run._id }).session(session || null);
      for (const rep of repayments) {
        const loan: any = await Loan.findById(rep.loanId).session(session || null);
        if (!loan) continue;
        loan.outstandingBalance = sumMoney([loan.outstandingBalance, rep.amount]);
        if (loan.status === 'closed' && loan.outstandingBalance > 0) loan.status = 'active';
        await loan.save({ session });
      }
      await LoanRepayment.deleteMany({ payrollRunId: run._id }, { session });

      // Adjustments consumed by this run become pending again.
      await PayrollAdjustment.updateMany({ workspaceId, appliedInRunId: run._id, status: 'applied' }, { $set: { status: 'pending', appliedInRunId: null } }, { session });

      // Reimbursed claims go back to whatever they were before.
      await Expense.updateMany({ workspaceId, payrollRunId: run._id }, [{ $set: {
        paymentStatus: { $ifNull: ['$payrollPrevPaymentStatus', 'PENDING'] },
        accountingStatus: { $ifNull: ['$payrollPrevAccountingStatus', 'PENDING'] },
        paymentDate: null, paymentReference: '$$REMOVE', payrollRunId: null, payrollPrevPaymentStatus: null, payrollPrevAccountingStatus: null,
      } }], { session, updatePipeline: true });

      // The payslips, bank batch and journal produced from the locked numbers are no longer valid.
      await Payslip.deleteMany({ workspaceId, payrollRunId: run._id }, { session });
      await BankPayment.deleteMany({ workspaceId, payrollRunId: run._id }, { session });
      await PayrollAccountingEntry.deleteMany({ workspaceId, payrollRunId: run._id }, { session });
    });

    await mirrorPeriodStatus({ ...run.toObject(), status: 'APPROVED' } as any);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'UNLOCK', reason, actorId: actor.id, actorModel: actor.model, actorName });
    res.json({ message: 'Payroll run unlocked — loans, adjustments, reimbursements and payslips were restored. Reopen it to change and recalculate.', run: await PayrollRun.findById(run._id) });
  } catch (err: any) {
    if (err instanceof PayrollConflictError) { res.status(409).json({ message: err.message }); return; }
    console.error('[payrollRuns/unlock]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Publish (bulk-publishes this run's payslips and tells the employees) ──
export async function publishPayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['LOCKED'], 'publish');
    if (!run) return;

    const slips = await Payslip.find({ workspaceId, payrollRunId: run._id }).select('employeeId status').lean();
    if (!slips.length) { res.status(409).json({ message: 'There are no payslips to publish for this run.' }); return; }
    await Payslip.updateMany({ workspaceId, payrollRunId: run._id, status: { $ne: 'PUBLISHED' } }, { $set: { status: 'PUBLISHED', publishedAt: new Date() } });

    run.status = 'PUBLISHED';
    run.publishedAt = new Date();
    await run.save();
    await mirrorPeriodStatus(run);

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'PUBLISH', actorId: actor.id, actorModel: actor.model, actorName });
    await createWorkspaceActivityNotification({ workspaceId: String(workspaceId), event: 'payslips_published', title: 'Payslips published', message: `Payslips for ${run.period} are now available to employees.`, link: `/dashboard/payslips` });
    // Each employee is told their own payslip is ready (previously only the admins were notified of a bulk publish).
    try {
      await createActivityNotification({
        workspaceId: String(workspaceId), baseRecipientIds: [...new Set(slips.map((s: any) => String(s.employeeId)))],
        event: 'payslip_published', title: 'Payslip available', message: `Your payslip for ${run.period} is now available.`, link: '/dashboard/payslips/my',
      } as any);
    } catch (e) { console.error('[payrollRuns/publish] employee notification failed', e); }

    res.json({ message: 'Payroll run published and payslips released to employees', run });
  } catch (err: any) {
    console.error('[payrollRuns/publish]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Mark the salaries as paid (when paid outside the bank-file flow) ─────
export async function markPayrollRunPaid(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['LOCKED', 'PUBLISHED'], 'mark as paid');
    if (!run) return;
    const paidOn = req.body?.paidOn ? new Date(req.body.paidOn) : new Date();
    if (Number.isNaN(paidOn.getTime())) { res.status(400).json({ message: 'paidOn is not a valid date' }); return; }

    run.paymentStatus = 'PAID';
    run.paidAt = paidOn;
    run.paymentReference = req.body?.reference ? String(req.body.reference).trim().slice(0, 120) : run.paymentReference;
    run.paymentNote = req.body?.note ? String(req.body.note).trim().slice(0, 300) : run.paymentNote;
    await run.save();

    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'MARK_PAID', reason: run.paymentReference, actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.json({ message: 'Payroll run marked as paid', run });
  } catch (err: any) {
    console.error('[payrollRuns/markPaid]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Delete a run that hasn't gone out (Draft / Calculated) ──────────────
export async function deletePayrollRun(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res, ['DRAFT', 'CALCULATED'], 'delete');
    if (!run) return;

    // Before Review nothing irreversible has happened (loans/payslips/reimbursements only change at Lock),
    // so removing the rows also frees every adjustment/claim/idempotency key the run was holding.
    await inTransaction(async (session) => {
      await PayrollEmployee.deleteMany({ workspaceId, payrollRunId: run._id }, { session });
      await PayrollRun.updateOne({ _id: run._id }, { $set: { isDeleted: true, idempotencyKey: null, calculating: false } }, { session });
    });
    await mirrorPeriodStatus({ ...run.toObject(), isDeleted: true } as any);

    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollRun', entityId: run._id, action: 'DELETE', before: { period: run.period, status: run.status }, actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.json({ message: 'Payroll run deleted' });
  } catch (err: any) {
    console.error('[payrollRuns/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Exceptions ──────────────────────────────────────────────────────────
export async function listPayrollRunExceptions(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const { severity } = req.query;
    const rows = await PayrollEmployee.find({ workspaceId, payrollRunId: req.params.id, 'exceptions.0': { $exists: true } })
      .select('employeeId employeeName employeeCode exceptions status').lean();

    const flattened = rows.flatMap((r) =>
      r.exceptions
        .filter((e: any) => !severity || e.severity === severity)
        .map((e: any) => ({
          employeeId: r.employeeId, employeeName: r.employeeName, employeeCode: r.employeeCode,
          payrollEmployeeId: r._id, code: e.code, message: e.message, severity: e.severity,
          resolvedAt: e.resolvedAt, resolutionNote: e.resolutionNote,
        }))
    );
    res.json({ exceptions: flattened });
  } catch (err: any) {
    console.error('[payrollRuns/exceptions]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Comparison ──────────────────────────────────────────────────────────
export async function getPayrollRunComparison(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await PayrollRun.findOne({ _id: req.params.id, workspaceId, isDeleted: false }).lean();
    if (!run) { res.status(404).json({ message: 'Payroll run not found' }); return; }
    if (!run.previousRunId) { res.json({ current: run.totals, previous: null, variance: null }); return; }

    const previous = await PayrollRun.findOne({ _id: run.previousRunId, workspaceId }).lean();
    const prevTotals = previous?.totals || { grossPayroll: 0, netPayroll: 0, employerCost: 0, employeeCount: 0, totalDeductions: 0 };

    function pct(cur: number, prev: number) { return prev === 0 ? null : Math.round(((cur - prev) / prev) * 1000) / 10; }

    res.json({
      current: run.totals,
      previous: prevTotals,
      variance: {
        grossPayroll: pct(run.totals.grossPayroll, prevTotals.grossPayroll),
        netPayroll: pct(run.totals.netPayroll, prevTotals.netPayroll),
        employerCost: pct(run.totals.employerCost, prevTotals.employerCost),
        employeeCount: run.totals.employeeCount - prevTotals.employeeCount,
        totalDeductions: pct(run.totals.totalDeductions, prevTotals.totalDeductions),
      },
    });
  } catch (err: any) {
    console.error('[payrollRuns/comparison]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Adjustments (post-lock corrections) ─────────────────────────────────
export async function createPayrollAdjustment(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const run = await loadRun(req, res);
    if (!run) return;
    if (!['LOCKED', 'PUBLISHED'].includes(run.status)) {
      res.status(409).json({ message: 'Adjustments can only be recorded against a locked or published payroll run' });
      return;
    }
    const { employeeId, type, componentId, componentCode, amount, reason } = req.body;
    if (!employeeId || !isObjectId(employeeId) || !ADJUSTMENT_TYPES.includes(type) || amount === undefined || !String(reason || '').trim()) {
      res.status(400).json({ message: `employeeId, type (${ADJUSTMENT_TYPES.join('|')}), amount and reason are required` });
      return;
    }
    const num = Number(amount);
    if (!Number.isFinite(num) || num === 0 || Math.abs(num) >= 1e9) { res.status(400).json({ message: 'amount must be a non-zero number' }); return; }
    // The adjustment must be about someone who was actually in this run.
    if (!(await PayrollEmployee.exists({ workspaceId, payrollRunId: run._id, employeeId }))) {
      res.status(400).json({ message: 'That employee was not part of this payroll run' });
      return;
    }

    const actor = currentActor(req);
    const adjustment = await PayrollAdjustment.create({
      workspaceId, payrollRunId: run._id, employeeId, type, componentId: componentId || null, componentCode,
      amount: type === 'reversal' ? -Math.abs(num) : num, reason: String(reason).trim(), status: 'pending', createdBy: actor.id, createdByModel: actor.model,
    });

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollAdjustment', entityId: adjustment._id, action: 'CREATE', after: adjustment.toObject(), reason, actorId: actor.id, actorModel: actor.model, actorName });

    res.status(201).json({ message: 'Adjustment recorded — it will be applied on the next payroll run for this employee', adjustment });
  } catch (err: any) {
    console.error('[payrollRuns/createAdjustment]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function cancelPayrollAdjustment(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const adjustment = await PayrollAdjustment.findOne({ _id: req.params.adjustmentId, workspaceId, payrollRunId: req.params.id });
    if (!adjustment) { res.status(404).json({ message: 'Adjustment not found' }); return; }
    if (adjustment.status !== 'pending') { res.status(409).json({ message: `Only a pending adjustment can be cancelled (this one is ${adjustment.status})` }); return; }

    adjustment.status = 'cancelled';
    await adjustment.save();
    // A run that already folded this adjustment into its numbers is now out of date and must be recalculated.
    const holders = await PayrollEmployee.find({ workspaceId, 'inputs.adjustmentIds': adjustment._id }).distinct('payrollRunId');
    if (holders.length) await PayrollRun.updateMany({ _id: { $in: holders }, status: { $in: ['CALCULATED', 'UNDER_REVIEW'] } }, { $set: { inputsChangedAfterCalculation: true } });

    const actor = currentActor(req);
    await writePayrollAudit({ workspaceId, entityType: 'PayrollAdjustment', entityId: adjustment._id, action: 'CANCEL', actorId: actor.id, actorModel: actor.model, actorName: await resolveActorName(actor.id, actor.model) });
    res.json({ message: 'Adjustment cancelled', adjustment });
  } catch (err: any) {
    console.error('[payrollRuns/cancelAdjustment]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listPayrollAdjustments(req: Request, res: Response): Promise<void> {
  try {
    if (!(await requireAdmin(req, res))) return;
    const workspaceId = (req as any).workspaceId;
    const filter: Record<string, any> = { workspaceId };
    if (req.params.id) filter.payrollRunId = req.params.id;
    if (req.query.employeeId) filter.employeeId = req.query.employeeId;
    if (req.query.status) filter.status = req.query.status;
    const adjustments = await PayrollAdjustment.find(filter).sort({ createdAt: -1 }).lean();
    res.json({ adjustments });
  } catch (err: any) {
    console.error('[payrollRuns/listAdjustments]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
