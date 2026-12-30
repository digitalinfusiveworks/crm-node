import { Request, Response } from 'express';
import PayrollConfiguration, { PAYROLL_FREQUENCIES, ROUNDING_RULES, computeIsComplete } from '../models/PayrollConfiguration';
import PayrollPeriod, { PAYROLL_PERIOD_STATUSES } from '../models/PayrollPeriod';
import PayrollGroup from '../models/PayrollGroup';
import TeamMember from '../models/TeamMember';
import { currentActor, resolveActorName, isOwnerOrAdmin, writePayrollAudit } from '../services/payrollHelpers';

// ─── Configuration (spec §3.2) ──────────────────────────────────────────────

export async function getConfiguration(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    let config = await PayrollConfiguration.findOne({ workspaceId });
    if (!config) {
      // Auto-create a default draft config on first read so the frontend
      // always has something to render/edit, rather than a 404 the UI has
      // to special-case (spec §3.2 "Required configuration must be completed
      // before payroll processing" implies configuration always exists in
      // some — possibly incomplete — state).
      config = await PayrollConfiguration.create({ workspaceId });
    }
    // Self-heal configs saved before the isComplete fix (stored flag stale, fields complete).
    const complete = computeIsComplete(config);
    if (config.isComplete !== complete) {
      await PayrollConfiguration.updateOne({ _id: config._id }, { $set: { isComplete: complete } });
      config.isComplete = complete;
    }
    res.json({ configuration: config });
  } catch (err: any) {
    console.error('[payrollConfig/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updateConfiguration(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) {
      res.status(403).json({ message: 'Owner or admin access required to change payroll configuration' });
      return;
    }
    const workspaceId = (req as any).workspaceId;
    const {
      legalEntityName, payrollEntityName, frequency, payDayOfMonth, cutOffDayOfMonth,
      workingDaysPerWeek, weekends, currency, financialYearStartMonth, taxYearStartMonth,
      timezone, roundingRule, decimalPlaces,
    } = req.body;

    if (frequency && !PAYROLL_FREQUENCIES.includes(frequency)) {
      res.status(400).json({ message: `frequency must be one of ${PAYROLL_FREQUENCIES.join(', ')}` });
      return;
    }
    if (roundingRule && !ROUNDING_RULES.includes(roundingRule)) {
      res.status(400).json({ message: `roundingRule must be one of ${ROUNDING_RULES.join(', ')}` });
      return;
    }

    const before = await PayrollConfiguration.findOne({ workspaceId }).lean();

    const update: Record<string, any> = {};
    if (legalEntityName !== undefined) update.legalEntityName = String(legalEntityName).trim();
    if (payrollEntityName !== undefined) update.payrollEntityName = String(payrollEntityName).trim();
    if (frequency !== undefined) update.frequency = frequency;
    if (payDayOfMonth !== undefined) update.payDayOfMonth = Math.min(28, Math.max(1, Number(payDayOfMonth)));
    if (cutOffDayOfMonth !== undefined) update.cutOffDayOfMonth = Math.min(28, Math.max(1, Number(cutOffDayOfMonth)));
    if (workingDaysPerWeek !== undefined) update.workingDaysPerWeek = Math.min(7, Math.max(4, Number(workingDaysPerWeek)));
    if (Array.isArray(weekends)) update.weekends = weekends.map(Number).filter((d) => d >= 0 && d <= 6);
    if (currency !== undefined) update.currency = String(currency).toUpperCase();
    if (financialYearStartMonth !== undefined) update.financialYearStartMonth = Math.min(12, Math.max(1, Number(financialYearStartMonth)));
    if (taxYearStartMonth !== undefined) update.taxYearStartMonth = Math.min(12, Math.max(1, Number(taxYearStartMonth)));
    if (timezone !== undefined) update.timezone = String(timezone);
    if (roundingRule !== undefined) update.roundingRule = roundingRule;
    if (decimalPlaces !== undefined) update.decimalPlaces = Number(decimalPlaces) === 2 ? 2 : 0;

    const actor = currentActor(req);
    update.updatedBy = actor.id;
    update.updatedByModel = actor.model;

    const config = await PayrollConfiguration.findOneAndUpdate(
      { workspaceId },
      { $set: update },
      { returnDocument: 'after', upsert: true, runValidators: true }
    );
    // findOneAndUpdate bypasses the pre('save') hook, so derive + persist the flag here.
    const complete = computeIsComplete(config);
    if (config.isComplete !== complete) {
      await PayrollConfiguration.updateOne({ _id: config._id }, { $set: { isComplete: complete } });
      config.isComplete = complete;
    }

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({
      workspaceId, entityType: 'PayrollConfiguration', entityId: config._id, action: 'UPDATE',
      before, after: config.toObject(), actorId: actor.id, actorModel: actor.model, actorName,
    });

    res.json({ message: 'Configuration updated', configuration: config });
  } catch (err: any) {
    console.error('[payrollConfig/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Payroll Groups (spec §2.1) ─────────────────────────────────────────────

export async function listPayrollGroups(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const groups = await PayrollGroup.find({ workspaceId, isDeleted: false }).sort({ name: 1 }).lean();
    res.json({ groups });
  } catch (err: any) {
    console.error('[payrollGroups/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function createPayrollGroup(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { name, description, memberIds } = req.body;
    if (!name || !String(name).trim()) { res.status(400).json({ message: 'name is required' }); return; }

    let validMemberIds: string[] = [];
    if (Array.isArray(memberIds) && memberIds.length) {
      const found = await TeamMember.find({ _id: { $in: memberIds }, invitedBy: workspaceId, isDeleted: false }).select('_id').lean();
      validMemberIds = found.map((m) => String(m._id));
    }

    const group = await PayrollGroup.create({ workspaceId, name: String(name).trim(), description, memberIds: validMemberIds });
    res.status(201).json({ message: 'Payroll group created', group });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A payroll group with this name already exists' }); return; }
    console.error('[payrollGroups/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updatePayrollGroup(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { id } = req.params;
    const { name, description, memberIds, isDefault } = req.body;

    const group = await PayrollGroup.findOne({ _id: id, workspaceId, isDeleted: false });
    if (!group) { res.status(404).json({ message: 'Payroll group not found' }); return; }

    if (name !== undefined) group.name = String(name).trim();
    if (description !== undefined) group.description = description;
    if (isDefault !== undefined) {
      group.isDefault = !!isDefault;
      // Only one group can be "default" at a time — clear the flag on every
      // other group in the workspace so the frontend's group picker has a
      // single unambiguous fallback.
      if (group.isDefault) {
        await PayrollGroup.updateMany(
          { workspaceId, _id: { $ne: group._id }, isDeleted: false },
          { $set: { isDefault: false } }
        );
      }
    }
    if (Array.isArray(memberIds)) {
      const found = await TeamMember.find({ _id: { $in: memberIds }, invitedBy: workspaceId, isDeleted: false }).select('_id').lean();
      group.memberIds = found.map((m) => m._id) as any;
    }
    await group.save();
    res.json({ message: 'Payroll group updated', group });
  } catch (err: any) {
    console.error('[payrollGroups/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deletePayrollGroup(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { id } = req.params;
    const group = await PayrollGroup.findOneAndUpdate(
      { _id: id, workspaceId, isDeleted: false },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!group) { res.status(404).json({ message: 'Payroll group not found' }); return; }
    res.json({ message: 'Payroll group deleted' });
  } catch (err: any) {
    console.error('[payrollGroups/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Payroll Calendar / Periods (spec §3.3) ─────────────────────────────────

export async function listPayrollPeriods(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { payrollGroupId } = req.query;
    const filter: Record<string, any> = { workspaceId, isDeleted: false };
    if (payrollGroupId) filter.payrollGroupId = payrollGroupId;
    const periods = await PayrollPeriod.find(filter).sort({ processingStart: -1 }).lean();
    res.json({ periods });
  } catch (err: any) {
    console.error('[payrollPeriods/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function createPayrollPeriod(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { period, label, payrollGroupId, processingStart, processingEnd, inputCutOffDate, approvalDate, payDate } = req.body;

    if (!period || !label || !processingStart || !processingEnd || !inputCutOffDate || !payDate) {
      res.status(400).json({ message: 'period, label, processingStart, processingEnd, inputCutOffDate and payDate are required' });
      return;
    }
    if (new Date(processingEnd) < new Date(processingStart)) {
      res.status(400).json({ message: 'processingEnd cannot be before processingStart' });
      return;
    }

    const created = await PayrollPeriod.create({
      workspaceId, period, label,
      payrollGroupId: payrollGroupId || null,
      processingStart: new Date(processingStart),
      processingEnd: new Date(processingEnd),
      inputCutOffDate: new Date(inputCutOffDate),
      approvalDate: approvalDate ? new Date(approvalDate) : null,
      payDate: new Date(payDate),
    });

    res.status(201).json({ message: 'Payroll period created', period: created });
  } catch (err: any) {
    if (err?.code === 11000) { res.status(409).json({ message: 'A payroll period already exists for this month and group' }); return; }
    console.error('[payrollPeriods/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updatePayrollPeriodStatus(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { id } = req.params;
    const { status } = req.body;
    if (!PAYROLL_PERIOD_STATUSES.includes(status)) {
      res.status(400).json({ message: `status must be one of ${PAYROLL_PERIOD_STATUSES.join(', ')}` });
      return;
    }
    const period = await PayrollPeriod.findOneAndUpdate(
      { _id: id, workspaceId, isDeleted: false },
      { $set: { status } },
      { returnDocument: 'after' }
    );
    if (!period) { res.status(404).json({ message: 'Payroll period not found' }); return; }
    res.json({ message: 'Payroll period updated', period });
  } catch (err: any) {
    console.error('[payrollPeriods/updateStatus]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
