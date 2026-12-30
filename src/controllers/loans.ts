import { Request, Response } from 'express';
import TeamMember from '../models/TeamMember';
import Loan, { LOAN_TYPES } from '../models/Loan';
import LoanRepayment from '../models/LoanRepayment';
import { currentActor, isOwnerOrAdmin, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';

export async function listLoans(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const admin = await isOwnerOrAdmin(req);
    const self = (req as any).accountType === 'member' ? String((req as any).userId) : null;

    const filter: Record<string, any> = { workspaceId };
    if (req.query.employeeId) filter.employeeId = req.query.employeeId;
    if (req.query.status) filter.status = req.query.status;
    if (!admin) {
      if (!self) { res.json({ loans: [] }); return; }
      filter.employeeId = self; // members can only ever see their own loans/advances
    }

    const loans = await Loan.find(filter).populate('employeeId', 'name employeeCode').sort({ createdAt: -1 }).lean();
    res.json({ loans });
  } catch (err: any) {
    console.error('[loans/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function createLoan(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { employeeId, type, principal, interestRatePercent, emiAmount, startDate, reason } = req.body;

    if (!employeeId || !LOAN_TYPES.includes(type) || !principal || Number(principal) <= 0 || !emiAmount || Number(emiAmount) <= 0 || !startDate) {
      res.status(400).json({ message: `employeeId, type (${LOAN_TYPES.join('|')}), a positive principal, a positive emiAmount and startDate are required` });
      return;
    }
    const employee = await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false });
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }

    const actor = currentActor(req);
    const loan = await Loan.create({
      workspaceId, employeeId, type, principal: Number(principal), interestRatePercent: interestRatePercent || 0,
      emiAmount: Number(emiAmount), startDate: new Date(startDate), outstandingBalance: Number(principal),
      status: 'active', reason, createdBy: actor.id, createdByModel: actor.model,
    });

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({ workspaceId, entityType: 'Loan', entityId: loan._id, action: 'CREATE', after: loan.toObject(), actorId: actor.id, actorModel: actor.model, actorName });

    res.status(201).json({ message: 'Loan/advance recorded', loan });
  } catch (err: any) {
    console.error('[loans/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updateLoanStatus(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { status } = req.body;
    if (!['active', 'closed', 'cancelled'].includes(status)) { res.status(400).json({ message: 'status must be active, closed or cancelled' }); return; }

    const loan = await Loan.findOneAndUpdate({ _id: req.params.id, workspaceId }, { $set: { status } }, { returnDocument: 'after' });
    if (!loan) { res.status(404).json({ message: 'Loan not found' }); return; }
    res.json({ message: 'Loan updated', loan });
  } catch (err: any) {
    console.error('[loans/updateStatus]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getLoanRepayments(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const loan = await Loan.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!loan) { res.status(404).json({ message: 'Loan not found' }); return; }

    const admin = await isOwnerOrAdmin(req);
    const self = (req as any).accountType === 'member' ? String((req as any).userId) : null;
    if (!admin && String(loan.employeeId) !== self) { res.status(403).json({ message: 'You can only view your own loan repayments' }); return; }

    const repayments = await LoanRepayment.find({ loanId: loan._id }).sort({ date: -1 }).lean();
    res.json({ loan, repayments });
  } catch (err: any) {
    console.error('[loans/repayments]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
