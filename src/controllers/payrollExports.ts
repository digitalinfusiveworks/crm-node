import { Request, Response } from 'express';
import PayrollRun from '../models/PayrollRun';
import PayrollEmployee from '../models/PayrollEmployee';
import SalaryComponent from '../models/SalaryComponent';
import BankPayment from '../models/BankPayment';
import PayrollAccountingEntry from '../models/PayrollAccountingEntry';
import TeamMember from '../models/TeamMember';
import { sumMoney } from '../utils/payrollMath';
import { isOwnerOrAdmin, currentActor, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';
import { startJob } from '../services/jobQueueService';

/**
 * Bank payment file + accounting/ERP export (spec §25). Per this session's
 * scoping decision, no real bank/ERP system is integrated — both produce a
 * generic CSV the admin uploads into whichever portal they actually use.
 * Both run through the Phase 6 async job tracker (services/
 * jobQueueService.ts) since a large run's export is exactly the kind of
 * bulk operation spec §23 wants off the request/response cycle.
 */

function toCsv(headers: string[], rows: (string | number)[][]): string {
  const esc = (v: string | number) => {
    let s = String(v ?? '');
    // CSV/formula injection: a text cell starting with = + - @ (or tab/CR) is executed as a formula by Excel/Sheets.
    // Prefix text cells with ' — numbers (incl. negatives) are left alone.
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
}

export async function generateBankExport(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { payrollRunId } = req.body;
    const run = await PayrollRun.findOne({ _id: payrollRunId, workspaceId, isDeleted: false }).lean();
    if (!run) { res.status(404).json({ message: 'Payroll run not found' }); return; }
    if (!['LOCKED', 'PUBLISHED'].includes(run.status)) { res.status(409).json({ message: 'A bank export can only be generated for a locked or published payroll run' }); return; }

    // One bank file per run. A second one is how salaries get paid twice, so it needs an explicit replace, and is
    // refused outright once any line has been reconciled (paid / failed) against the existing file.
    const existingBatch = await BankPayment.findOne({ workspaceId, payrollRunId }).sort({ createdAt: -1 });
    if (existingBatch) {
      if ((existingBatch.lines || []).some((l: any) => l.status !== 'pending')) {
        res.status(409).json({ message: 'A bank file for this run already has reconciled payments, so it can\'t be regenerated.', bankPaymentId: existingBatch._id });
        return;
      }
      if (req.body?.replace !== true) {
        res.status(409).json({ message: 'A bank file already exists for this run. Download that one, or confirm to replace it.', bankPaymentId: existingBatch._id, canReplace: true });
        return;
      }
    }

    const actor = currentActor(req);
    const { jobId } = await startJob(workspaceId, 'BANK_EXPORT', { payrollRunId }, actor.id, actor.model, async ({ setProgress }) => {
      if (existingBatch) await BankPayment.deleteOne({ _id: existingBatch._id });
      await setProgress(10);
      const rows = await PayrollEmployee.find({ workspaceId, payrollRunId }).lean();
      const salaries = await TeamMember.find({ _id: { $in: rows.map((r) => r.employeeId) } }).select('name').lean();
      const EmployeeSalaryModel = (await import('../models/EmployeeSalary')).default;
      // Prefer the exact salary row this run was calculated from (PayrollEmployee.employeeSalaryId):
      // "the currently open row" can be a future-dated revision that isn't in force yet (and has
      // no bank details). Fall back to the open row only for legacy rows without the reference.
      const salaryIds = rows.map((r: any) => r.employeeSalaryId).filter(Boolean);
      const [pinnedDocs, openDocs] = await Promise.all([
        salaryIds.length
          ? EmployeeSalaryModel.find({ workspaceId, _id: { $in: salaryIds } }).select('+bankAccountNumber +bankIfsc +bankAccountName employeeId').lean()
          : Promise.resolve([] as any[]),
        EmployeeSalaryModel.find({ workspaceId, employeeId: { $in: rows.map((r) => r.employeeId) }, status: 'active', effectiveTo: null })
          .select('+bankAccountNumber +bankIfsc +bankAccountName employeeId').lean(),
      ]);
      const pinnedById = new Map((pinnedDocs as any[]).map((s: any) => [String(s._id), s]));
      const openByEmployee = new Map((openDocs as any[]).map((s: any) => [String(s.employeeId), s]));
      const bankByEmployee = new Map<string, any>();
      for (const r of rows as any[]) {
        const pinned = r.employeeSalaryId ? pinnedById.get(String(r.employeeSalaryId)) : undefined;
        const chosen = pinned?.bankAccountNumber ? pinned : (openByEmployee.get(String(r.employeeId)) ?? pinned);
        if (chosen) bankByEmployee.set(String(r.employeeId), chosen);
      }
      await setProgress(50);

      let missingBankInfoCount = 0;
      // Only people actually owed money go in the bank file (a zero-net row is nobody to transfer to).
      const payable = rows.filter((r: any) => (r.netPay || 0) > 0);
      const lines = payable.map((r: any) => {
        const bank = bankByEmployee.get(String(r.employeeId));
        if (!bank?.bankAccountNumber) missingBankInfoCount++;
        return {
          employeeId: r.employeeId, employeeCode: r.employeeCode, employeeName: r.employeeName,
          bankAccountNumber: bank?.bankAccountNumber, bankIfsc: bank?.bankIfsc, bankAccountName: bank?.bankAccountName,
          netPay: r.netPay, paymentReference: `${run.period}-${r.employeeCode || String(r.employeeId).slice(-6)}`,
          status: 'pending' as const,
        };
      });

      const bankPayment = await BankPayment.create({
        workspaceId, payrollRunId, period: run.period,
        totalAmount: sumMoney(lines.map((l) => l.netPay)), employeeCount: lines.length, missingBankInfoCount,
        lines, generatedBy: actor.id, generatedByModel: actor.model,
      });
      await setProgress(90);

      const actorName = await resolveActorName(actor.id, actor.model);
      await writePayrollAudit({ workspaceId, entityType: 'BankPayment', entityId: bankPayment._id, action: 'GENERATE', actorId: actor.id, actorModel: actor.model, actorName });

      return { bankPaymentId: bankPayment._id, employeeCount: lines.length, totalAmount: bankPayment.totalAmount, missingBankInfoCount, skippedZeroNet: rows.length - payable.length };
    });

    res.status(202).json({ message: 'Bank export job started', jobId });
  } catch (err: any) {
    console.error('[exports/bank]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listBankPayments(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const filter: Record<string, any> = { workspaceId };
    if (req.query.payrollRunId) filter.payrollRunId = req.query.payrollRunId;
    const payments = await BankPayment.find(filter).sort({ createdAt: -1 }).lean();
    res.json({ payments });
  } catch (err: any) {
    console.error('[exports/listBank]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function downloadBankPaymentCsv(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const payment = await BankPayment.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!payment) { res.status(404).json({ message: 'Bank payment batch not found' }); return; }

    const csv = toCsv(
      ['Employee Code', 'Employee Name', 'Account Number', 'IFSC', 'Account Name', 'Net Pay', 'Payment Reference', 'Status'],
      payment.lines.map((l) => [l.employeeCode || '', l.employeeName, l.bankAccountNumber || '', l.bankIfsc || '', l.bankAccountName || '', l.netPay, l.paymentReference || '', l.status])
    );
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="bank-payment-${payment.period}.csv"`);
    res.send(csv);
  } catch (err: any) {
    console.error('[exports/downloadBank]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** Reconciliation (Phase 7) — mark individual bank payment lines paid/failed after the admin runs them through their actual bank portal. */
export async function reconcileBankPaymentLine(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { status, note } = req.body;
    if (!['paid', 'failed'].includes(status)) { res.status(400).json({ message: 'status must be paid or failed' }); return; }

    const payment = await BankPayment.findOne({ _id: req.params.id, workspaceId });
    if (!payment) { res.status(404).json({ message: 'Bank payment batch not found' }); return; }
    const line = payment.lines.find((l: any) => String(l.employeeId) === req.params.employeeId);
    if (!line) { res.status(404).json({ message: 'Payment line not found for this employee' }); return; }

    line.status = status;
    line.reconciledAt = new Date();
    line.reconciliationNote = note;
    await payment.save();

    // Roll the line statuses up to the run: all paid -> PAID, some -> PARTIALLY_PAID.
    const lines = payment.lines as any[];
    const paid = lines.filter((l) => l.status === 'paid').length;
    const next = lines.length && paid === lines.length ? 'PAID' : paid > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
    await PayrollRun.updateOne(
      { _id: payment.payrollRunId, workspaceId },
      { $set: { paymentStatus: next, paidAt: next === 'PAID' ? new Date() : null } },
    );

    res.json({ message: 'Payment line reconciled', payment, runPaymentStatus: next });
  } catch (err: any) {
    console.error('[exports/reconcile]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function generateAccountingExport(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { payrollRunId } = req.body;
    const run = await PayrollRun.findOne({ _id: payrollRunId, workspaceId, isDeleted: false }).lean();
    if (!run) { res.status(404).json({ message: 'Payroll run not found' }); return; }
    if (!['LOCKED', 'PUBLISHED'].includes(run.status)) { res.status(409).json({ message: 'An accounting export can only be generated for a locked or published payroll run' }); return; }

    const actor = currentActor(req);
    const { jobId } = await startJob(workspaceId, 'ACCOUNTING_EXPORT', { payrollRunId }, actor.id, actor.model, async ({ setProgress }) => {
      await setProgress(10);
      const [rows, components] = await Promise.all([
        PayrollEmployee.find({ workspaceId, payrollRunId }).lean(),
        SalaryComponent.find({ workspaceId }).lean(),
      ]);
      const codeToComponent = new Map(components.map((c: any) => [c.code, c]));
      await setProgress(40);

      // Double-entry journal for the run. Debits = every cost to the company (earnings + employer contributions).
      // Credits = what is owed out of it: statutory/other deductions, the employer-contribution liability, and the
      // NET SALARY PAYABLE to employees. Because net = earnings - deductions, the two sides always balance
      // (any sub-paisa rounding is posted to a ROUNDING line so the file is importable as-is).
      const byGl = new Map<string, { glAccountName: string; debit: number; credit: number }>();
      const VARIABLE_GL: Record<string, [string, string]> = {
        OVERTIME: ['OVERTIME_EXPENSE', 'Overtime'], BONUS: ['BONUS_EXPENSE', 'Bonus / Incentive'], ARREARS: ['ARREARS_EXPENSE', 'Arrears'],
        REIMBURSEMENT: ['REIMBURSEMENT_EXPENSE', 'Reimbursements'], LEAVE_ENCASHMENT: ['LEAVE_ENCASHMENT_EXPENSE', 'Leave Encashment'],
        ADJUSTMENT: ['PAYROLL_ADJUSTMENT', 'Payroll Adjustment'], TDS: ['TDS_PAYABLE', 'Income Tax (TDS) payable'], LOAN_EMI: ['LOAN_RECOVERY', 'Loan / advance recovery'],
      };
      const post = (glCode: string, glName: string, amount: number, side: 'debit' | 'credit') => {
        if (!amount) return;
        const entry = byGl.get(glCode) || { glAccountName: glName, debit: 0, credit: 0 };
        entry[side] = sumMoney([entry[side], amount]);
        byGl.set(glCode, entry);
      };
      const addLine = (code: string, name: string, amount: number, side: 'debit' | 'credit') => {
        const comp = codeToComponent.get(code);
        const variable = VARIABLE_GL[code];
        const glCode = comp?.accountingCode || variable?.[0] || `UNMAPPED_${side.toUpperCase()}`;
        // A line with no accounting code is a LUMP of every such component, so it must not borrow the name of whichever component happened
        // to come first (a ₹3,00,000 line labelled just "Basic" is wrong). Name it for what it is, and say how to split it.
        const unmappedName = side === 'debit'
          ? 'Unmapped earnings & employer costs (set an Accounting Code on these salary components)'
          : 'Unmapped deductions (set an Accounting Code on these salary components)';
        post(glCode, comp?.accountingCode ? comp.name : (variable?.[1] || unmappedName), amount, side);
      };
      let netTotal = 0; let employerTotal = 0;
      for (const r of rows) {
        for (const e of r.earnings || []) addLine(e.code, e.name, e.amount, 'debit');
        for (const d of r.deductions || []) addLine(d.code, d.name, d.amount, 'credit');
        for (const c of r.employerContributions || []) { addLine(c.code, c.name, c.amount, 'debit'); employerTotal = sumMoney([employerTotal, c.amount]); }
        netTotal = sumMoney([netTotal, r.netPay || 0]);
      }
      post('EMPLOYER_CONTRIBUTIONS_PAYABLE', 'Employer contributions payable', employerTotal, 'credit');
      post('SALARY_PAYABLE', 'Net salary payable', netTotal, 'credit');
      const debitSoFar = sumMoney(Array.from(byGl.values()).map((v) => v.debit));
      const creditSoFar = sumMoney(Array.from(byGl.values()).map((v) => v.credit));
      const diff = sumMoney([debitSoFar, -creditSoFar]);
      if (Math.abs(diff) >= 0.005) post('ROUNDING', 'Payroll rounding difference', Math.abs(diff), diff > 0 ? 'credit' : 'debit');
      await setProgress(80);

      const lines = Array.from(byGl.entries()).map(([glAccountCode, v]) => ({ glAccountCode, glAccountName: v.glAccountName, debit: v.debit, credit: v.credit }));
      const entry = await PayrollAccountingEntry.create({
        workspaceId, payrollRunId, period: run.period, lines,
        totalDebit: sumMoney(lines.map((l) => l.debit)), totalCredit: sumMoney(lines.map((l) => l.credit)),
        generatedBy: actor.id, generatedByModel: actor.model,
      });

      const actorName = await resolveActorName(actor.id, actor.model);
      await writePayrollAudit({ workspaceId, entityType: 'PayrollAccountingEntry', entityId: entry._id, action: 'GENERATE', actorId: actor.id, actorModel: actor.model, actorName });

      return { accountingEntryId: entry._id, lineCount: lines.length, totalDebit: entry.totalDebit, totalCredit: entry.totalCredit };
    });

    res.status(202).json({ message: 'Accounting export job started', jobId });
  } catch (err: any) {
    console.error('[exports/accounting]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listAccountingEntries(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const filter: Record<string, any> = { workspaceId };
    if (req.query.payrollRunId) filter.payrollRunId = req.query.payrollRunId;
    const entries = await PayrollAccountingEntry.find(filter).sort({ createdAt: -1 }).lean();
    res.json({ entries });
  } catch (err: any) {
    console.error('[exports/listAccounting]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function downloadAccountingCsv(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const entry = await PayrollAccountingEntry.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!entry) { res.status(404).json({ message: 'Accounting export not found' }); return; }
    const csv = toCsv(['GL Account Code', 'GL Account Name', 'Debit', 'Credit'], entry.lines.map((l) => [l.glAccountCode, l.glAccountName, l.debit, l.credit]));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="accounting-export-${entry.period}.csv"`);
    res.send(csv);
  } catch (err: any) {
    console.error('[exports/downloadAccounting]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
