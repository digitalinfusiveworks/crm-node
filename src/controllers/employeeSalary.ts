import { Request, Response } from 'express';
import TeamMember from '../models/TeamMember';
import SalaryStructure from '../models/SalaryStructure';
import SalaryComponent from '../models/SalaryComponent';
import EmployeeSalary from '../models/EmployeeSalary';
import SalaryRevision, { REVISION_REASONS } from '../models/SalaryRevision';
import { resolveStructureComponents, totalsByCategory } from '../services/salaryStructureResolver';
import { currentActor, isOwnerOrAdmin, resolveActorName, writePayrollAudit } from '../services/payrollHelpers';

const BANK_SELECT = '+bankAccountNumber +bankIfsc +bankAccountName';

/** A new salary row must keep the employee's bank account unless a new one is supplied — otherwise every raise silently blanks it. */
function bankFor(existing: any, body: { bankAccountNumber?: string; bankIfsc?: string; bankAccountName?: string }) {
  return {
    bankAccountNumber: body.bankAccountNumber || existing?.bankAccountNumber,
    bankIfsc: body.bankIfsc || existing?.bankIfsc,
    bankAccountName: body.bankAccountName || existing?.bankAccountName,
  };
}

/** Non-fatal notes shown after assigning/revising a salary: does what we'll pay actually add up to the CTC? */
function ctcWarnings(components: { category: string; amount: number }[], monthlyCTC: number, resolverWarnings: string[] = []): string[] {
  const t = totalsByCategory(components as any);
  const allocated = Math.round((t.earnings + t.employerContributions) * 100) / 100;
  const diff = Math.round((monthlyCTC - allocated) * 100) / 100;
  const out = [...resolverWarnings];
  if (Math.abs(diff) > 1) {
    out.push(`Earnings ₹${t.earnings.toLocaleString('en-IN')} + employer contributions ₹${t.employerContributions.toLocaleString('en-IN')} = ₹${allocated.toLocaleString('en-IN')}/month, but monthly CTC is ₹${monthlyCTC.toLocaleString('en-IN')} (${diff > 0 ? 'short by' : 'over by'} ₹${Math.abs(diff).toLocaleString('en-IN')}). Add a "balancing" component (e.g. Special Allowance) to the structure so pay matches CTC.`);
  }
  return out;
}

async function loadStructureVersion(workspaceId: any, structureId: string, versionId?: string) {
  const structure = await SalaryStructure.findOne({ _id: structureId, workspaceId, isDeleted: false }).lean();
  if (!structure) return { error: 'Salary structure not found' as const };
  const version = versionId
    ? structure.versions.find((v: any) => String(v._id) === String(versionId))
    : [...structure.versions].sort((a: any, b: any) => new Date(b.effectiveFrom).getTime() - new Date(a.effectiveFrom).getTime())[0];
  if (!version) return { error: 'Salary structure version not found' as const };
  return { structure, version };
}

async function resolveAmounts(workspaceId: any, version: any, monthlyCTC: number) {
  const componentIds = version.components.map((c: any) => c.componentId);
  const defs = await SalaryComponent.find({ _id: { $in: componentIds }, workspaceId }).lean();
  const defsMap = new Map(defs.map((d: any) => [String(d._id), d]));
  return resolveStructureComponents(
    version.components.map((c: any) => ({ componentId: String(c.componentId), code: c.code, name: c.name, category: c.category })),
    defsMap as any,
    monthlyCTC
  );
}

// ─── Get an employee's current salary + history ─────────────────────────
export async function getEmployeeSalary(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const canSeeSensitive = await isOwnerOrAdmin(req);
    // Salary is private: owner/Admin, or the employee looking at their OWN record. Colleagues are refused.
    if (!canSeeSensitive && !((req as any).accountType === 'member' && String((req as any).userId) === String(employeeId))) {
      res.status(403).json({ message: 'You can only view your own salary' });
      return;
    }

    const employee = await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false }).lean();
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }

    // Bank fields are `select: false` on the schema — only surfaced to owner/Admin (spec §21 "Salary and bank data must be restricted").
    const query = EmployeeSalary.find({ workspaceId, employeeId }).sort({ effectiveFrom: -1 });
    if (canSeeSensitive) query.select('+bankAccountNumber +bankIfsc +bankAccountName');
    const history = await query.lean();

    // "Current" = the row actually in force today. A future-dated revision is an open 'active' row too, but it hasn't started.
    const now = new Date();
    const inForce = (h: any) => h.status !== 'cancelled' && new Date(h.effectiveFrom) <= now && (!h.effectiveTo || new Date(h.effectiveTo) >= now);
    const current = history.find(inForce) || history.find((h) => h.status === 'active' && !h.effectiveTo && new Date(h.effectiveFrom) <= now) || null;
    const upcoming = history.find((h) => h.status === 'active' && new Date(h.effectiveFrom) > now) || null;

    res.json({ current, upcoming, history });
  } catch (err: any) {
    console.error('[employeeSalary/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List all employees' current salary (Employee Salary table, spec §3.6) ─
export async function listEmployeeSalaries(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { payrollGroupId, q } = req.query;

    const filter: Record<string, any> = { workspaceId, status: 'active', effectiveTo: null };
    if (payrollGroupId) filter.payrollGroupId = payrollGroupId;

    let rows = await EmployeeSalary.find(filter).populate('employeeId', 'name email employeeCode department designation').lean();
    if (q) {
      const needle = String(q).toLowerCase();
      rows = rows.filter((r: any) =>
        r.employeeId?.name?.toLowerCase().includes(needle) || r.employeeId?.employeeCode?.toLowerCase().includes(needle));
    }
    res.json({ salaries: rows });
  } catch (err: any) {
    console.error('[employeeSalary/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Initial assignment (spec §3.6) ─────────────────────────────────────
export async function assignEmployeeSalary(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const {
      salaryStructureId, salaryStructureVersionId, annualCTC, effectiveFrom,
      payrollGroupId, bankAccountNumber, bankIfsc, bankAccountName,
    } = req.body;

    const employee = await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false });
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }
    if (!salaryStructureId || !annualCTC || Number(annualCTC) <= 0) {
      res.status(400).json({ message: 'salaryStructureId and a positive annualCTC are required' });
      return;
    }

    const resolvedStructure = await loadStructureVersion(workspaceId, salaryStructureId, salaryStructureVersionId);
    if ('error' in resolvedStructure) { res.status(404).json({ message: resolvedStructure.error }); return; }
    const { version } = resolvedStructure;

    const monthlyCTC = Math.round((Number(annualCTC) / 12) * 100) / 100;
    const { components, unresolvedCodes, warnings: resolverWarnings } = await resolveAmounts(workspaceId, version, monthlyCTC);
    if (unresolvedCodes.length) {
      res.status(422).json({ message: `Could not resolve amounts for component(s): ${unresolvedCodes.join(', ')} — check the structure's component dependencies.` });
      return;
    }

    const newEffectiveFrom = effectiveFrom ? new Date(effectiveFrom) : new Date();

    // Close any currently-open salary row for this employee before opening a new one.
    const existing = await EmployeeSalary.findOne({ workspaceId, employeeId, status: 'active', effectiveTo: null }).select(BANK_SELECT);
    if (existing) {
      existing.status = 'superseded';
      existing.effectiveTo = new Date(newEffectiveFrom.getTime() - 24 * 60 * 60 * 1000);
      await existing.save();
    }

    const actor = currentActor(req);
    const salary = await EmployeeSalary.create({
      workspaceId, employeeId,
      salaryStructureId,
      salaryStructureVersionId: version._id,
      effectiveFrom: newEffectiveFrom, effectiveTo: null,
      annualCTC: Number(annualCTC), monthlyCTC,
      components,
      payrollGroupId: payrollGroupId || null,
      status: 'active',
      reason: existing ? 'Correction' : 'Initial assignment',
      ...bankFor(existing, { bankAccountNumber, bankIfsc, bankAccountName }),
      createdBy: actor.id, createdByModel: actor.model,
    } as any);

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({
      workspaceId, entityType: 'EmployeeSalary', entityId: salary._id, action: existing ? 'REASSIGN' : 'CREATE',
      after: { annualCTC: salary.annualCTC, monthlyCTC: salary.monthlyCTC, employeeId }, actorId: actor.id, actorModel: actor.model, actorName,
    });

    const warnings = ctcWarnings(components, monthlyCTC, resolverWarnings);
    res.status(201).json({ message: 'Salary assigned', salary, warnings });
  } catch (err: any) {
    console.error('[employeeSalary/assign]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Salary Revisions (spec §3.7) ───────────────────────────────────────

export async function createSalaryRevision(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const { reason, note, salaryStructureId, salaryStructureVersionId, annualCTC, effectiveDate } = req.body;

    if (!REVISION_REASONS.includes(reason)) {
      res.status(400).json({ message: `reason must be one of ${REVISION_REASONS.join(', ')}` });
      return;
    }
    if (!annualCTC || Number(annualCTC) <= 0 || !effectiveDate) {
      res.status(400).json({ message: 'annualCTC and effectiveDate are required' });
      return;
    }

    const employee = await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false });
    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }

    const current = await EmployeeSalary.findOne({ workspaceId, employeeId, status: 'active', effectiveTo: null });
    const targetStructureId = salaryStructureId || current?.salaryStructureId;
    if (!targetStructureId) { res.status(400).json({ message: 'salaryStructureId is required (employee has no current salary to default from)' }); return; }

    const resolvedStructure = await loadStructureVersion(workspaceId, String(targetStructureId), salaryStructureVersionId);
    if ('error' in resolvedStructure) { res.status(404).json({ message: resolvedStructure.error }); return; }
    const { version } = resolvedStructure;

    const monthlyCTC = Math.round((Number(annualCTC) / 12) * 100) / 100;
    const { components, unresolvedCodes, warnings: resolverWarnings } = await resolveAmounts(workspaceId, version, monthlyCTC);
    if (unresolvedCodes.length) {
      res.status(422).json({ message: `Could not resolve amounts for component(s): ${unresolvedCodes.join(', ')}` });
      return;
    }

    const actor = currentActor(req);
    const revision = await SalaryRevision.create({
      workspaceId, employeeId,
      currentSalaryId: current?._id || null,
      reason, note,
      proposedSalaryStructureId: targetStructureId,
      proposedSalaryStructureVersionId: version._id,
      proposedAnnualCTC: Number(annualCTC), proposedMonthlyCTC: monthlyCTC,
      proposedComponents: components,
      effectiveDate: new Date(effectiveDate),
      status: 'pending',
      requestedBy: actor.id, requestedByModel: actor.model,
    } as any);

    res.status(201).json({ message: 'Salary revision created', revision, warnings: ctcWarnings(components, monthlyCTC, resolverWarnings) });
  } catch (err: any) {
    console.error('[employeeSalary/createRevision]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function listSalaryRevisions(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { status, employeeId } = req.query;
    const filter: Record<string, any> = { workspaceId };
    if (status) filter.status = status;
    if (employeeId) filter.employeeId = employeeId;
    const revisions = await SalaryRevision.find(filter)
      .populate('employeeId', 'name employeeCode')
      .sort({ createdAt: -1 })
      .lean();
    res.json({ revisions });
  } catch (err: any) {
    console.error('[employeeSalary/listRevisions]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// Approving creates the new EmployeeSalary row and closes the previous one —
// same "supersede, never mutate" pattern as assignEmployeeSalary.
export async function approveSalaryRevision(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const revision = await SalaryRevision.findOne({ _id: req.params.id, workspaceId });
    if (!revision) { res.status(404).json({ message: 'Salary revision not found' }); return; }
    if (revision.status !== 'pending') { res.status(409).json({ message: `Revision is already ${revision.status}` }); return; }

    const actor = currentActor(req);
    // Segregation of duties (spec §8): the same person shouldn't request and approve their own revision request.
    if (String(revision.requestedBy) === String(actor.id)) {
      res.status(403).json({ message: 'You cannot approve a salary revision you requested yourself' });
      return;
    }

    const existing = await EmployeeSalary.findOne({ workspaceId, employeeId: revision.employeeId, status: 'active', effectiveTo: null }).select(BANK_SELECT);
    if (existing) {
      existing.status = 'superseded';
      existing.effectiveTo = new Date(revision.effectiveDate.getTime() - 24 * 60 * 60 * 1000);
      await existing.save();
    }

    const newSalary = await EmployeeSalary.create({
      workspaceId, employeeId: revision.employeeId,
      salaryStructureId: revision.proposedSalaryStructureId,
      salaryStructureVersionId: revision.proposedSalaryStructureVersionId,
      effectiveFrom: revision.effectiveDate, effectiveTo: null,
      annualCTC: revision.proposedAnnualCTC, monthlyCTC: revision.proposedMonthlyCTC,
      components: revision.proposedComponents,
      payrollGroupId: existing?.payrollGroupId || null,
      status: 'active',
      ...bankFor(existing, {}),
      sourceRevisionId: revision._id,
      reason: revision.reason,
      createdBy: actor.id, createdByModel: actor.model,
    });

    revision.status = 'approved';
    revision.reviewedBy = actor.id;
    revision.reviewedByModel = actor.model;
    revision.reviewedAt = new Date();
    revision.reviewNote = req.body?.note;
    revision.resultingSalaryId = newSalary._id as any;
    await revision.save();

    const actorName = await resolveActorName(actor.id, actor.model);
    await writePayrollAudit({
      workspaceId, entityType: 'SalaryRevision', entityId: revision._id, action: 'APPROVE',
      after: { resultingSalaryId: newSalary._id }, actorId: actor.id, actorModel: actor.model, actorName,
    });

    res.json({ message: 'Salary revision approved', revision, salary: newSalary });
  } catch (err: any) {
    console.error('[employeeSalary/approveRevision]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function rejectSalaryRevision(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const revision = await SalaryRevision.findOne({ _id: req.params.id, workspaceId });
    if (!revision) { res.status(404).json({ message: 'Salary revision not found' }); return; }
    if (revision.status !== 'pending') { res.status(409).json({ message: `Revision is already ${revision.status}` }); return; }

    const actor = currentActor(req);
    revision.status = 'rejected';
    revision.reviewedBy = actor.id;
    revision.reviewedByModel = actor.model;
    revision.reviewedAt = new Date();
    revision.reviewNote = req.body?.note;
    await revision.save();

    res.json({ message: 'Salary revision rejected', revision });
  } catch (err: any) {
    console.error('[employeeSalary/rejectRevision]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function cancelSalaryRevision(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const revision = await SalaryRevision.findOneAndUpdate(
      { _id: req.params.id, workspaceId, status: 'pending' },
      { $set: { status: 'cancelled' } },
      { returnDocument: 'after' }
    );
    if (!revision) { res.status(404).json({ message: 'Pending salary revision not found' }); return; }
    res.json({ message: 'Salary revision cancelled', revision });
  } catch (err: any) {
    console.error('[employeeSalary/cancelRevision]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Phase 7 — Bulk operations (spec §14 bulk approve/reject, §24 bulk import) ───
//
// Each item in a bulk request is applied independently and wrapped in its
// own try/catch: one bad row must never sink the rest of the batch. The
// per-item logic below is the same maker-checker rule the single-item
// endpoints enforce (pending-only, segregation of duties on approve), just
// looped — there is deliberately no new code path for the underlying save.

async function approveOneRevision(workspaceId: any, revisionId: string, actor: { id: any; model: 'User' | 'TeamMember' }, note?: string) {
  const revision = await SalaryRevision.findOne({ _id: revisionId, workspaceId });
  if (!revision) return { id: revisionId, ok: false, error: 'Salary revision not found' };
  if (revision.status !== 'pending') return { id: revisionId, ok: false, error: `Revision is already ${revision.status}` };
  if (String(revision.requestedBy) === String(actor.id)) {
    return { id: revisionId, ok: false, error: 'You cannot approve a salary revision you requested yourself' };
  }

  const existing = await EmployeeSalary.findOne({ workspaceId, employeeId: revision.employeeId, status: 'active', effectiveTo: null });
  if (existing) {
    existing.status = 'superseded';
    existing.effectiveTo = new Date(revision.effectiveDate.getTime() - 24 * 60 * 60 * 1000);
    await existing.save();
  }

  const newSalary = await EmployeeSalary.create({
    workspaceId, employeeId: revision.employeeId,
    salaryStructureId: revision.proposedSalaryStructureId,
    salaryStructureVersionId: revision.proposedSalaryStructureVersionId,
    effectiveFrom: revision.effectiveDate, effectiveTo: null,
    annualCTC: revision.proposedAnnualCTC, monthlyCTC: revision.proposedMonthlyCTC,
    components: revision.proposedComponents,
    payrollGroupId: existing?.payrollGroupId || null,
    status: 'active',
    sourceRevisionId: revision._id,
    reason: revision.reason,
    createdBy: actor.id, createdByModel: actor.model,
  });

  revision.status = 'approved';
  revision.reviewedBy = actor.id;
  revision.reviewedByModel = actor.model;
  revision.reviewedAt = new Date();
  revision.reviewNote = note;
  revision.resultingSalaryId = newSalary._id as any;
  await revision.save();

  const actorName = await resolveActorName(actor.id, actor.model);
  await writePayrollAudit({
    workspaceId, entityType: 'SalaryRevision', entityId: revision._id, action: 'APPROVE',
    after: { resultingSalaryId: newSalary._id }, actorId: actor.id, actorModel: actor.model, actorName,
  });

  return { id: revisionId, ok: true, revisionId: revision._id, salaryId: newSalary._id };
}

async function rejectOneRevision(workspaceId: any, revisionId: string, actor: { id: any; model: 'User' | 'TeamMember' }, note?: string) {
  const revision = await SalaryRevision.findOne({ _id: revisionId, workspaceId });
  if (!revision) return { id: revisionId, ok: false, error: 'Salary revision not found' };
  if (revision.status !== 'pending') return { id: revisionId, ok: false, error: `Revision is already ${revision.status}` };

  revision.status = 'rejected';
  revision.reviewedBy = actor.id;
  revision.reviewedByModel = actor.model;
  revision.reviewedAt = new Date();
  revision.reviewNote = note;
  await revision.save();

  return { id: revisionId, ok: true, revisionId: revision._id };
}

export async function bulkApproveSalaryRevisions(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { revisionIds, note } = req.body;
    if (!Array.isArray(revisionIds) || !revisionIds.length) { res.status(400).json({ message: 'revisionIds (non-empty array) is required' }); return; }

    const actor = currentActor(req);
    const results: any[] = [];
    for (const id of revisionIds) {
      try { results.push(await approveOneRevision(workspaceId, String(id), actor, note)); }
      catch (e: any) { results.push({ id, ok: false, error: e?.message || 'Server error' }); }
    }
    res.json({ message: 'Bulk approve completed', succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
  } catch (err: any) {
    console.error('[employeeSalary/bulkApprove]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function bulkRejectSalaryRevisions(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { revisionIds, note } = req.body;
    if (!Array.isArray(revisionIds) || !revisionIds.length) { res.status(400).json({ message: 'revisionIds (non-empty array) is required' }); return; }

    const actor = currentActor(req);
    const results: any[] = [];
    for (const id of revisionIds) {
      try { results.push(await rejectOneRevision(workspaceId, String(id), actor, note)); }
      catch (e: any) { results.push({ id, ok: false, error: e?.message || 'Server error' }); }
    }
    res.json({ message: 'Bulk reject completed', succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
  } catch (err: any) {
    console.error('[employeeSalary/bulkReject]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/**
 * Bulk employee-salary import (spec §24). Runs the SAME assignment logic
 * `assignEmployeeSalary` uses (close any open row, resolve structure
 * components, create a new active `EmployeeSalary`), just once per CSV/JSON
 * row, each independently try/caught. There is no async job wrapper here —
 * a salary-assignment batch is small enough (dozens to a few hundred rows)
 * to run inline, unlike the payroll-run-scale exports in `payrollExports.ts`.
 */
export async function bulkImportEmployeeSalaries(req: Request, res: Response): Promise<void> {
  try {
    if (!(await isOwnerOrAdmin(req))) { res.status(403).json({ message: 'Owner or admin access required' }); return; }
    const workspaceId = (req as any).workspaceId;
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) { res.status(400).json({ message: 'rows (non-empty array) is required' }); return; }
    if (rows.length > 1000) { res.status(413).json({ message: 'A single bulk import is capped at 1000 rows — split into smaller batches' }); return; }

    const actor = currentActor(req);
    const results: any[] = [];

    for (const row of rows) {
      const rowId = row.employeeCode || row.employeeId || '(unknown)';
      try {
        const { employeeId, employeeCode, salaryStructureId, salaryStructureVersionId, annualCTC, effectiveFrom, payrollGroupId, bankAccountNumber, bankIfsc, bankAccountName } = row;

        const employee = employeeId
          ? await TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: false })
          : await TeamMember.findOne({ employeeCode, invitedBy: workspaceId, isDeleted: false });
        if (!employee) { results.push({ row: rowId, ok: false, error: 'Employee not found' }); continue; }
        if (!salaryStructureId || !annualCTC || Number(annualCTC) <= 0) { results.push({ row: rowId, ok: false, error: 'salaryStructureId and a positive annualCTC are required' }); continue; }

        const resolvedStructure = await loadStructureVersion(workspaceId, salaryStructureId, salaryStructureVersionId);
        if ('error' in resolvedStructure) { results.push({ row: rowId, ok: false, error: resolvedStructure.error }); continue; }
        const { version } = resolvedStructure;

        const monthlyCTC = Math.round((Number(annualCTC) / 12) * 100) / 100;
        const { components, unresolvedCodes, warnings: resolverWarnings } = await resolveAmounts(workspaceId, version, monthlyCTC);
        if (unresolvedCodes.length) { results.push({ row: rowId, ok: false, error: `Could not resolve amounts for: ${unresolvedCodes.join(', ')}` }); continue; }

        const newEffectiveFrom = effectiveFrom ? new Date(effectiveFrom) : new Date();
        const existing = await EmployeeSalary.findOne({ workspaceId, employeeId: employee._id, status: 'active', effectiveTo: null }).select(BANK_SELECT);
        if (existing) {
          existing.status = 'superseded';
          existing.effectiveTo = new Date(newEffectiveFrom.getTime() - 24 * 60 * 60 * 1000);
          await existing.save();
        }

        const salary = await EmployeeSalary.create({
          workspaceId, employeeId: employee._id,
          salaryStructureId, salaryStructureVersionId: version._id,
          effectiveFrom: newEffectiveFrom, effectiveTo: null,
          annualCTC: Number(annualCTC), monthlyCTC,
          components,
          payrollGroupId: payrollGroupId || null,
          status: 'active',
          reason: existing ? 'Bulk import correction' : 'Bulk import — initial assignment',
          ...bankFor(existing, { bankAccountNumber, bankIfsc, bankAccountName }),
          createdBy: actor.id, createdByModel: actor.model,
        } as any);

        const actorName = await resolveActorName(actor.id, actor.model);
        await writePayrollAudit({
          workspaceId, entityType: 'EmployeeSalary', entityId: salary._id, action: existing ? 'BULK_REASSIGN' : 'BULK_CREATE',
          after: { annualCTC: salary.annualCTC, monthlyCTC: salary.monthlyCTC, employeeId: employee._id }, actorId: actor.id, actorModel: actor.model, actorName,
        });

        results.push({ row: rowId, ok: true, salaryId: salary._id, employeeId: employee._id, warnings: ctcWarnings(components, monthlyCTC, resolverWarnings) });
      } catch (e: any) {
        results.push({ row: rowId, ok: false, error: e?.message || 'Server error' });
      }
    }

    res.json({ message: 'Bulk import completed', succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
  } catch (err: any) {
    console.error('[employeeSalary/bulkImport]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
