import { Request, Response } from 'express';
import Onboarding, {
  ONBOARDING_STATUSES, VERIFIABLE_SECTIONS, VERIFICATION_STATUSES,
} from '../models/Onboarding';
import IdentityDocument, { DOCUMENT_TYPES, MANDATORY_DOCUMENT_TYPES, DocumentType } from '../models/IdentityDocument';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import Policy from '../models/Policy';
import PolicyAcknowledgment from '../models/PolicyAcknowledgment';
import FileAsset from '../models/FileAsset';
import { encryptValue } from '../utils/encryption';
import { validatePan, validateAadhaar, maskPan, maskAadhaar, maskGeneric } from '../utils/identityDocument';
import { getReportingSubtreeIds } from '../utils/recordVisibility';
import { createActivityNotification } from '../services/notificationService';
import { missingOnboardingFields, APPROVABLE_STATUSES, isOnboardingLocked } from '../services/onboardingRules';
import { validateOnboardingDraft } from '../utils/onboardingValidation';

// ─── Shared helpers ─────────────────────────────────────────────────────────

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  const workspaceId = (req as any).workspaceId ?? (req as any).userId;
  return {
    id: (req as any).userId ?? workspaceId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

async function resolveActorName(actorId?: any, actorModel?: string): Promise<string> {
  if (!actorId) return 'Someone';
  if (actorModel === 'TeamMember') {
    const m = await TeamMember.findById(actorId).select('name').lean();
    return m?.name || 'Someone';
  }
  const u = await User.findById(actorId).select('name').lean();
  return u?.name || 'Someone';
}

/**
 * Returns which currently-active policies this employee has NOT
 * acknowledged at their current version — empty array means fully
 * complete. Owner/superadmin accounts always pass unconditionally —
 * PolicyAcknowledgment records are only ever created against a
 * TeamMember, so a User (Owner) account structurally can never have one.
 *
 * Includes requiredVersion/acknowledgedVersion/employeeId in the result so
 * a genuine mismatch (stale version vs. no record at all vs. wrong id) is
 * visible from the API response itself, not just "pending: true/false".
 */
/**
 * Pure rule: which active policies are not acknowledged at their current version?
 *
 * An acknowledgment saved before the `policyVersion` field existed has no version
 * stored. The rest of the policy module reads the full document, where Mongoose
 * fills in the schema default (1), so those members already show as acknowledged
 * on the Policy page and at login. This check reads raw (.lean()) rows, which get
 * no defaults, so a missing version has to be treated as 1 here as well —
 * otherwise those members are told they "acknowledged version undefined" forever.
 */
export function computePendingPolicies(
  activePolicies: any[],
  acks: any[],
  employeeId: string,
): any[] {
  const ackMap = new Map<string, number>(
    acks.map((a) => [String(a.policyId), typeof a.policyVersion === 'number' ? a.policyVersion : 1]),
  );

  const versionOf = (p: any): number => (typeof p.version === 'number' ? p.version : 1);
  return activePolicies
    .filter((p) => ackMap.get(String(p._id)) !== versionOf(p))
    .map((p) => ({
      _id: String(p._id),
      title: p.title,
      requiredVersion: versionOf(p),
      acknowledgedVersion: ackMap.has(String(p._id)) ? ackMap.get(String(p._id)) : null,
      employeeIdChecked: employeeId,
    }));
}

async function getPendingPolicies(req: Request, workspaceId: string, employeeId: string): Promise<any[]> {
  if ((req as any).accountType !== 'member') return [];
  const activePolicies = await Policy.find({ workspaceId, isActive: true }).select('_id title version').lean();
  if (activePolicies.length === 0) return [];
  const acks = await PolicyAcknowledgment.find({ teamMemberId: employeeId }).select('policyId policyVersion').lean();
  return computePendingPolicies(activePolicies, acks, employeeId);
}

async function getOrCreateOnboarding(workspaceId: string, employeeId: string) {
  let onboarding = await Onboarding.findOne({ workspaceId, employeeId });
  if (!onboarding) {
    onboarding = await Onboarding.create({ workspaceId, employeeId });
    await TeamMember.findByIdAndUpdate(employeeId, { $set: { onboardingStatus: onboarding.status } });
  }
  return onboarding;
}

async function syncEmployeeOnboardingStatus(employeeId: any, status: string) {
  await TeamMember.findByIdAndUpdate(employeeId, { $set: { onboardingStatus: status } });
}

/**
 * Self-onboarding is a workflow for EMPLOYEES. It does not apply to the workspace
 * owner, to Admin-accessLevel team members (they administer it), or to CRM users
 * who were never added as employees (vendors, partners ...).
 */
async function isOnboardingExempt(req: Request): Promise<boolean> {
  const accountType = (req as any).accountType;
  if (accountType === 'owner') return true;
  if (accountType !== 'member') return false;
  const member = await TeamMember.findById((req as any).userId).select('role isEmployee').populate('role', 'accessLevel').lean();
  if ((member?.role as any)?.accessLevel === 'Admin') return true;
  return member?.isEmployee !== true;
}

const EXEMPT_MESSAGE = 'Self-onboarding applies to employees only. Ask an admin to add you as an employee.';

function documentMasker(type: DocumentType): (v: string) => string {
  if (type === 'PAN') return maskPan;
  if (type === 'AADHAAR') return maskAadhaar;
  return maskGeneric;
}

/** Strips the encrypted number before any document object leaves this module. */
export function shapeDocument(doc: any) {
  const { documentNumberEncrypted, ...rest } = doc;
  return rest;
}

/** Manager-tier reviewers only see their reporting subtree; Admin/owner see everyone. */
async function resolveReviewerVisibility(req: Request, workspaceId: string): Promise<Record<string, any> | null> {
  const accountType = (req as any).accountType;
  if (accountType !== 'member') return null; // owner/superadmin — unrestricted

  const member = await TeamMember.findById((req as any).userId).select('role').populate('role', 'accessLevel').lean();
  const accessLevel = (member?.role as any)?.accessLevel;
  if (accessLevel === 'Admin') return null;

  const visibleIds = await getReportingSubtreeIds(String((req as any).userId), workspaceId);
  return { employeeId: { $in: visibleIds } };
}

async function assertReviewAccess(req: Request, employeeId: string, workspaceId: string): Promise<boolean> {
  const visibilityFilter = await resolveReviewerVisibility(req, workspaceId);
  if (!visibilityFilter) return true;
  return !!(await TeamMember.exists({ _id: employeeId, ...visibilityFilter }));
}

// ═════════════════════════════ EMPLOYEE SELF-SERVICE ═══════════════════════

// GET /api/onboarding/me
export async function getMyOnboarding(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const employeeId = (req as any).userId;

    if (await isOnboardingExempt(req)) {
      res.status(403).json({ message: EXEMPT_MESSAGE, code: 'NOT_AN_EMPLOYEE' });
      return;
    }

    const onboarding = await getOrCreateOnboarding(String(workspaceId), String(employeeId));
    const documents = await IdentityDocument.find({ workspaceId, employeeId }).lean();
    const pendingPolicies = await getPendingPolicies(req, String(workspaceId), String(employeeId));

    res.json({
      onboarding,
      documents: documents.map(shapeDocument),
      policiesCompleted: pendingPolicies.length === 0,
      pendingPolicies,
      mandatoryDocumentTypes: MANDATORY_DOCUMENT_TYPES,
    });
  } catch (err) {
    console.error('[onboarding/getMy]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// PATCH /api/onboarding/me
// Body: { personalDetails?, contactDetails?, address?, emergencyContact? } — partial, draft-save semantics.
export async function updateMyOnboarding(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const employeeId = (req as any).userId;

    if (await isOnboardingExempt(req)) {
      res.status(403).json({ message: EXEMPT_MESSAGE, code: 'NOT_AN_EMPLOYEE' });
      return;
    }

    const pendingPolicies = await getPendingPolicies(req, String(workspaceId), String(employeeId));
    if (pendingPolicies.length > 0) {
      res.status(400).json({
        message: `Complete mandatory policy acknowledgment before starting onboarding — pending: ${pendingPolicies.map((p) => p.title).join(', ')}`,
        pendingPolicies,
      });
      return;
    }

    const onboarding = await getOrCreateOnboarding(String(workspaceId), String(employeeId));

    if (isOnboardingLocked(onboarding.status)) {
      res.status(400).json({ message: `Onboarding is currently "${onboarding.status}" and can't be edited right now.` });
      return;
    }

    // Types, lengths, characters and unknown keys are checked BEFORE anything is applied, so a bad value
    // never half-saves the draft. Completeness / per-country format is checked again at submit.
    const draft = validateOnboardingDraft(req.body);
    if (draft.error !== undefined) {
      res.status(400).json({ message: draft.error, field: draft.field });
      return;
    }
    const { personalDetails, contactDetails, address, emergencyContact } = draft.value;
    if (personalDetails)  Object.assign(onboarding.personalDetails, personalDetails);
    if (contactDetails)   Object.assign(onboarding.contactDetails, contactDetails);
    if (address)          Object.assign(onboarding.address, address);
    if (emergencyContact) Object.assign(onboarding.emergencyContact, emergencyContact);

    // A resubmission-in-progress after a correction request moves back to
    // "in progress" the moment they start editing again.
    if (onboarding.status === 'CORRECTION_REQUIRED') {
      onboarding.status = 'ONBOARDING_IN_PROGRESS';
    }

    await onboarding.save();
    await syncEmployeeOnboardingStatus(employeeId, onboarding.status);

    res.json({ message: 'Draft saved', onboarding });
  } catch (err) {
    console.error('[onboarding/updateMy]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/onboarding/me/documents
// Body: { documentType, documentNumber, fileId, issuingState?, validFrom?, validUntil?, issueDate?, expiryDate?, issuingCountry? }
export async function uploadMyDocument(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const employeeId = (req as any).userId;

    if (await isOnboardingExempt(req)) {
      res.status(403).json({ message: EXEMPT_MESSAGE, code: 'NOT_AN_EMPLOYEE' });
      return;
    }

    const pendingPolicies = await getPendingPolicies(req, String(workspaceId), String(employeeId));
    if (pendingPolicies.length > 0) {
      res.status(400).json({
        message: `Complete mandatory policy acknowledgment before starting onboarding — pending: ${pendingPolicies.map((p) => p.title).join(', ')}`,
        pendingPolicies,
      });
      return;
    }

    // Same lock as the draft save: while HR has the submission (or it is approved) documents can't be replaced,
    // because a re-upload resets that document's verification to PENDING.
    const current = await getOrCreateOnboarding(String(workspaceId), String(employeeId));
    if (isOnboardingLocked(current.status)) {
      res.status(400).json({ message: `Onboarding is currently "${current.status}" and documents can't be changed right now.` });
      return;
    }

    const {
      documentType, documentNumber, fileId, fileIdBack,
      issuingState, validFrom, validUntil, issueDate, expiryDate, issuingCountry,
    } = req.body;

    if (!documentType || !DOCUMENT_TYPES.includes(documentType)) {
      res.status(400).json({ message: `documentType must be one of: ${DOCUMENT_TYPES.join(', ')}` });
      return;
    }
    if (!documentNumber || !String(documentNumber).trim()) {
      res.status(400).json({ message: 'documentNumber is required' });
      return;
    }
    if (!fileId) {
      res.status(400).json({ message: 'fileId is required — upload the document via /api/files/upload-url first' });
      return;
    }
    // Aadhaar requires both sides of the card — a single scan isn't enough
    // for HR/Admin to verify it (spec §7 "Aadhaar", front + back).
    if (documentType === 'AADHAAR' && !fileIdBack) {
      res.status(400).json({ message: 'fileIdBack is required for Aadhaar — please upload both the front and back of the card' });
      return;
    }

    if (documentType === 'PAN') {
      const err = validatePan(documentNumber);
      if (err) { res.status(400).json({ message: err }); return; }
    }
    if (documentType === 'AADHAAR') {
      const err = validateAadhaar(documentNumber);
      if (err) { res.status(400).json({ message: err }); return; }
    }

    // The file(s) must already be a confirmed upload, belong to this
    // workspace, and be tagged for this specific purpose (never accept a
    // random FileAsset).
    const fileAsset = await FileAsset.findOne({ _id: fileId, workspaceId, module: 'identityDocument', status: 'confirmed' }).lean();
    if (!fileAsset) {
      res.status(400).json({ message: 'File not found, not confirmed, or not uploaded for identityDocument' });
      return;
    }
    if (documentType === 'AADHAAR') {
      const backAsset = await FileAsset.findOne({ _id: fileIdBack, workspaceId, module: 'identityDocument', status: 'confirmed' }).lean();
      if (!backAsset) {
        res.status(400).json({ message: 'Back-side file not found, not confirmed, or not uploaded for identityDocument' });
        return;
      }
    }

    // Only your own scans: attaching a colleague's file to your record would also give you the right to open it.
    const fileIds = documentType === 'AADHAAR' ? [fileId, fileIdBack] : [fileId];
    if (await FileAsset.countDocuments({ _id: { $in: fileIds }, workspaceId, uploadedBy: employeeId }) !== new Set(fileIds.map(String)).size) {
      res.status(400).json({ message: 'Please upload the document yourself before submitting it' });
      return;
    }

    const masker = documentMasker(documentType);
    const normalizedNumber = documentType === 'AADHAAR'
      ? String(documentNumber).replace(/\s+/g, '')
      : String(documentNumber).trim().toUpperCase();

    const update: any = {
      workspaceId, employeeId, documentType,
      documentNumberMasked: masker(normalizedNumber),
      documentNumberEncrypted: encryptValue(normalizedNumber),
      fileId,
      fileIdBack: documentType === 'AADHAAR' ? fileIdBack : null,
      // Re-upload always resets verification — a new document needs fresh review.
      status: 'PENDING',
      correctionReason: '',
      verifiedBy: null, verifiedByModel: null, verifiedAt: null,
    };
    if (documentType === 'DRIVING_LICENCE') {
      update.issuingState = issuingState || null;
      update.validFrom = validFrom ? new Date(validFrom) : null;
      update.validUntil = validUntil ? new Date(validUntil) : null;
    }
    if (documentType === 'PASSPORT') {
      update.issueDate = issueDate ? new Date(issueDate) : null;
      update.expiryDate = expiryDate ? new Date(expiryDate) : null;
      update.issuingCountry = issuingCountry || null;
    }

    const document = await IdentityDocument.findOneAndUpdate(
      { employeeId, documentType },
      update,
      { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
    ).lean();

    // Moving off CORRECTION_REQUIRED the same way updateMyOnboarding does,
    // since uploading a document is itself a correction action.
    const onboarding = await getOrCreateOnboarding(String(workspaceId), String(employeeId));
    if (onboarding.status === 'CORRECTION_REQUIRED') {
      onboarding.status = 'ONBOARDING_IN_PROGRESS';
      await onboarding.save();
      await syncEmployeeOnboardingStatus(employeeId, onboarding.status);
    }

    res.status(201).json({ message: 'Document saved', document: shapeDocument(document) });
  } catch (err) {
    console.error('[onboarding/uploadMyDocument]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/onboarding/me/submit
// Body: { declaration: true }
export async function submitOnboarding(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const employeeId = (req as any).userId;

    if (await isOnboardingExempt(req)) {
      res.status(403).json({ message: EXEMPT_MESSAGE, code: 'NOT_AN_EMPLOYEE' });
      return;
    }

    const pendingPolicies = await getPendingPolicies(req, String(workspaceId), String(employeeId));
    if (pendingPolicies.length > 0) {
      res.status(400).json({
        message: `Complete mandatory policy acknowledgment before submitting onboarding — pending: ${pendingPolicies.map((p) => p.title).join(', ')}`,
        pendingPolicies,
      });
      return;
    }

    if (req.body?.declaration !== true) {
      res.status(400).json({ message: 'You must confirm the declaration before submitting' });
      return;
    }

    const onboarding = await getOrCreateOnboarding(String(workspaceId), String(employeeId));
    if (!['ONBOARDING_IN_PROGRESS', 'CORRECTION_REQUIRED', 'REJECTED'].includes(onboarding.status)) {
      res.status(400).json({ message: `Onboarding can't be submitted from status "${onboarding.status}"` });
      return;
    }

    // The four profile sections have to actually be filled in - otherwise a reviewer
    // would be asked to "verify" empty sections.
    const missingFields = missingOnboardingFields(onboarding.toObject());
    if (missingFields.length) {
      res.status(400).json({ message: `Please complete: ${missingFields.join(', ')}`, missingFields });
      return;
    }

    const documents = await IdentityDocument.find({ workspaceId, employeeId }).select('documentType').lean();
    const uploadedTypes = new Set(documents.map((d) => d.documentType));
    const missing = MANDATORY_DOCUMENT_TYPES.filter((t) => !uploadedTypes.has(t));
    if (missing.length) {
      res.status(400).json({ message: `Missing mandatory document(s): ${missing.join(', ')}` });
      return;
    }

    // Both "corrections were requested on a section" and "the whole thing was
    // rejected" land back on RESUBMITTED — the review queue and reviewer UI
    // already treat that status as "needs another look", so a full rejection
    // doesn't need a status of its own.
    const wasRejected = onboarding.status === 'REJECTED';
    const wasReopened = wasRejected || onboarding.status === 'CORRECTION_REQUIRED';
    onboarding.status = wasReopened ? 'RESUBMITTED' : 'SUBMITTED_FOR_VERIFICATION';
    onboarding.submittedAt = new Date();
    onboarding.declarationAccepted = true;
    onboarding.declarationAcceptedAt = new Date();
    if (wasRejected) {
      // Stale — it explained the previous rejected attempt, not this one.
      // The employee's own updates are what's now under review.
      onboarding.rejectionReason = '';
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    onboarding.history.push({
      at: new Date(), actorId: actor.id, actorModel: actor.model, actorName,
      action: wasRejected ? 'resubmitted_after_rejection' : (wasReopened ? 'resubmitted' : 'submitted'),
    } as any);

    await onboarding.save();
    await syncEmployeeOnboardingStatus(employeeId, onboarding.status);

    // Notify the workspace owner + this employee's reporting manager (if any) — they're the likely reviewers.
    const employee = await TeamMember.findById(employeeId).select('name reportingManager reportingManagerModel').lean();
    const recipientIds: (string | null)[] = [String(workspaceId)];
    if (employee?.reportingManagerModel === 'TeamMember' && employee.reportingManager) {
      recipientIds.push(String(employee.reportingManager));
    }
    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(actor.id),
      baseRecipientIds: recipientIds,
      event: wasReopened ? 'onboarding-resubmitted' : 'onboarding-submitted',
      title: wasReopened ? 'Onboarding resubmitted' : 'New onboarding submission',
      message: `${employee?.name || 'An employee'} ${wasRejected ? 'updated and resubmitted' : wasReopened ? 'resubmitted' : 'submitted'} onboarding for verification`,
      link: `/dashboard/onboarding/${employeeId}`,
    });

    res.json({ message: 'Submitted for verification', onboarding });
  } catch (err) {
    console.error('[onboarding/submit]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ═════════════════════════════ HR / ADMIN / MANAGER REVIEW ═════════════════

// GET /api/onboarding/review-queue?status=&missingDocuments=
export async function getReviewQueue(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { status, missingDocuments } = req.query;

    const filter: Record<string, any> = { workspaceId };
    if (status) {
      if (!ONBOARDING_STATUSES.includes(status as any)) {
        res.status(400).json({ message: `status must be one of: ${ONBOARDING_STATUSES.join(', ')}` });
        return;
      }
      filter.status = status;
    } else {
      // Default view: things that actually need reviewer attention.
      filter.status = { $in: ['SUBMITTED_FOR_VERIFICATION', 'UNDER_REVIEW', 'RESUBMITTED'] };
    }

    const visibilityFilter = await resolveReviewerVisibility(req, String(workspaceId));
    if (visibilityFilter) Object.assign(filter, visibilityFilter);

    const onboardings = await Onboarding.find(filter)
      .populate({
        path: 'employeeId',
        select: 'name email employeeCode department designation location joiningDate reportingManager reportingManagerModel isEmployee',
        populate: [
          { path: 'department', select: 'name' },
          { path: 'designation', select: 'name' },
          { path: 'location', select: 'name' },
          { path: 'reportingManager', select: 'name email', strictPopulate: false },
        ],
      })
      .sort({ submittedAt: -1 })
      .lean();

    // Drop a dangling record (deleted employee) and anyone no longer an employee.
    let shaped = onboardings.filter((o: any) => o.employeeId && o.employeeId.isEmployee === true);

    if (missingDocuments === 'true') {
      const ids = shaped.map((o: any) => o.employeeId._id);
      const docs = await IdentityDocument.find({ employeeId: { $in: ids } }).select('employeeId documentType').lean();
      const byEmployee = new Map<string, Set<string>>();
      docs.forEach((d) => {
        const key = String(d.employeeId);
        if (!byEmployee.has(key)) byEmployee.set(key, new Set());
        byEmployee.get(key)!.add(d.documentType);
      });
      shaped = shaped.filter((o: any) => {
        const has = byEmployee.get(String(o.employeeId._id)) || new Set();
        return MANDATORY_DOCUMENT_TYPES.some((t) => !has.has(t));
      });
    }

    res.json({
      total: shaped.length,
      // Flatten employeeId.reportingManager -> employeeId.managerName, same
      // shape convention as GET /api/employees, so the queue table doesn't
      // have to know about the raw populated object.
      queue: shaped.map((o: any) => ({
        ...o,
        employeeId: { ...o.employeeId, managerName: o.employeeId?.reportingManager?.name || null },
      })),
    });
  } catch (err) {
    console.error('[onboarding/reviewQueue]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// GET /api/onboarding/:employeeId/review
export async function getReviewDetail(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;

    if (!(await assertReviewAccess(req, String(employeeId), String(workspaceId)))) {
      res.status(403).json({ message: "You don't have permission to review this employee" });
      return;
    }

    const [employee, onboarding, documents] = await Promise.all([
      TeamMember.findOne({ _id: employeeId, invitedBy: workspaceId, isDeleted: { $ne: true } })
        .select('-tempPassword -permissions')
        .populate('role', 'name')
        .populate('department', 'name')
        .populate('designation', 'name')
        .populate('location', 'name')
        .populate({ path: 'reportingManager', select: 'name email', strictPopulate: false })
        .lean(),
      Onboarding.findOne({ workspaceId, employeeId }).lean(),
      IdentityDocument.find({ workspaceId, employeeId }).lean(),
    ]);

    if (!employee) { res.status(404).json({ message: 'Employee not found' }); return; }
    if (!onboarding) { res.status(404).json({ message: 'This employee has not started onboarding yet' }); return; }

    res.json({ employee, onboarding, documents: documents.map(shapeDocument) });
  } catch (err) {
    console.error('[onboarding/reviewDetail]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/onboarding/:employeeId/verify
// Body: { targetType: 'section' | 'document', field, status, note? }
export async function verifyItem(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const { targetType, field, status, note } = req.body;

    if (!(await assertReviewAccess(req, String(employeeId), String(workspaceId)))) {
      res.status(403).json({ message: "You don't have permission to review this employee" });
      return;
    }
    if (!['section', 'document'].includes(targetType)) {
      res.status(400).json({ message: 'targetType must be "section" or "document"' });
      return;
    }
    if (!VERIFICATION_STATUSES.includes(status)) {
      res.status(400).json({ message: `status must be one of: ${VERIFICATION_STATUSES.join(', ')}` });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    if (targetType === 'section') {
      if (!VERIFIABLE_SECTIONS.includes(field)) {
        res.status(400).json({ message: `field must be one of: ${VERIFIABLE_SECTIONS.join(', ')}` });
        return;
      }
      const onboarding = await Onboarding.findOne({ workspaceId, employeeId });
      if (!onboarding) { res.status(404).json({ message: 'Onboarding record not found' }); return; }

      const entry = onboarding.fieldVerifications.find((f) => f.field === field);
      if (entry) {
        entry.status = status; entry.note = note || ''; entry.verifiedBy = actor.id; entry.verifiedByModel = actor.model; entry.verifiedAt = now;
      } else {
        onboarding.fieldVerifications.push({ field, status, note: note || '', verifiedBy: actor.id, verifiedByModel: actor.model, verifiedAt: now } as any);
      }
      if (onboarding.status === 'SUBMITTED_FOR_VERIFICATION' || onboarding.status === 'RESUBMITTED') onboarding.status = 'UNDER_REVIEW';
      onboarding.history.push({ at: now, actorId: actor.id, actorModel: actor.model, actorName, action: 'section_verified', detail: `${field}: ${status}` } as any);
      await onboarding.save();
      await syncEmployeeOnboardingStatus(employeeId, onboarding.status);
      res.json({ message: 'Section updated', onboarding });
      return;
    }

    // targetType === 'document'
    if (!DOCUMENT_TYPES.includes(field)) {
      res.status(400).json({ message: `field must be one of: ${DOCUMENT_TYPES.join(', ')}` });
      return;
    }
    const document = await IdentityDocument.findOneAndUpdate(
      { workspaceId, employeeId, documentType: field },
      { $set: { status, correctionReason: status === 'CORRECTION_REQUIRED' ? (note || '') : '', verifiedBy: actor.id, verifiedByModel: actor.model, verifiedAt: now } },
      { returnDocument: 'after' }
    ).lean();
    if (!document) { res.status(404).json({ message: 'Document not found for this employee' }); return; }

    const onboarding = await Onboarding.findOne({ workspaceId, employeeId });
    if (onboarding) {
      if (onboarding.status === 'SUBMITTED_FOR_VERIFICATION' || onboarding.status === 'RESUBMITTED') onboarding.status = 'UNDER_REVIEW';
      onboarding.history.push({ at: now, actorId: actor.id, actorModel: actor.model, actorName, action: 'document_verified', detail: `${field}: ${status}` } as any);
      await onboarding.save();
      await syncEmployeeOnboardingStatus(employeeId, onboarding.status);
    }

    res.json({ message: 'Document updated', document: shapeDocument(document) });
  } catch (err) {
    console.error('[onboarding/verifyItem]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/onboarding/:employeeId/verify-all
// One-click bulk verify: marks every section and every uploaded document
// that isn't already VERIFIED/NOT_APPLICABLE as VERIFIED, in a single
// action — the single-button equivalent of clicking "Mark Verified" on
// each row individually. Anything already REJECTED or CORRECTION_REQUIRED
// is included too (bulk-verifying supersedes an earlier correction request
// once the reviewer is satisfied everything now looks right).
export async function verifyAllOnboarding(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;

    if (!(await assertReviewAccess(req, String(employeeId), String(workspaceId)))) {
      res.status(403).json({ message: "You don't have permission to review this employee" });
      return;
    }

    const onboarding = await Onboarding.findOne({ workspaceId, employeeId });
    if (!onboarding) { res.status(404).json({ message: 'Onboarding record not found' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    const verifiedFields: string[] = [];
    VERIFIABLE_SECTIONS.forEach((field) => {
      const entry = onboarding.fieldVerifications.find((f) => f.field === field);
      if (entry) {
        if (entry.status !== 'VERIFIED') verifiedFields.push(field);
        entry.status = 'VERIFIED'; entry.note = ''; entry.verifiedBy = actor.id; entry.verifiedByModel = actor.model; entry.verifiedAt = now;
      } else {
        verifiedFields.push(field);
        onboarding.fieldVerifications.push({ field, status: 'VERIFIED', note: '', verifiedBy: actor.id, verifiedByModel: actor.model, verifiedAt: now } as any);
      }
    });

    const documents = await IdentityDocument.find({ workspaceId, employeeId });
    const verifiedDocs: string[] = [];
    for (const doc of documents) {
      if (doc.status === 'VERIFIED' || doc.status === 'NOT_APPLICABLE') continue;
      verifiedDocs.push(doc.documentType);
      doc.status = 'VERIFIED';
      doc.correctionReason = '';
      doc.verifiedBy = actor.id; doc.verifiedByModel = actor.model; doc.verifiedAt = now;
      await doc.save();
    }

    if (onboarding.status === 'SUBMITTED_FOR_VERIFICATION' || onboarding.status === 'RESUBMITTED') onboarding.status = 'UNDER_REVIEW';
    const detailParts = [
      verifiedFields.length ? `sections: ${verifiedFields.join(', ')}` : null,
      verifiedDocs.length ? `documents: ${verifiedDocs.join(', ')}` : null,
    ].filter(Boolean);
    onboarding.history.push({
      at: now, actorId: actor.id, actorModel: actor.model, actorName,
      action: 'bulk_verified',
      detail: detailParts.length ? detailParts.join(' — ') : 'Everything was already verified',
    } as any);
    await onboarding.save();
    await syncEmployeeOnboardingStatus(employeeId, onboarding.status);

    const freshDocuments = await IdentityDocument.find({ workspaceId, employeeId }).lean();
    res.json({ message: 'Everything verified', onboarding, documents: freshDocuments.map(shapeDocument) });
  } catch (err) {
    console.error('[onboarding/verifyAll]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/onboarding/:employeeId/request-correction
// Body: { targetType: 'section' | 'document', field, reason }
export async function requestCorrection(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const { targetType, field, reason } = req.body;

    if (!(await assertReviewAccess(req, String(employeeId), String(workspaceId)))) {
      res.status(403).json({ message: "You don't have permission to review this employee" });
      return;
    }
    if (!['section', 'document'].includes(targetType)) {
      res.status(400).json({ message: 'targetType must be "section" or "document"' });
      return;
    }
    if (!reason || !String(reason).trim()) {
      res.status(400).json({ message: 'reason is required' });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    const onboarding = await Onboarding.findOne({ workspaceId, employeeId });
    if (!onboarding) { res.status(404).json({ message: 'Onboarding record not found' }); return; }

    if (targetType === 'section') {
      if (!VERIFIABLE_SECTIONS.includes(field)) { res.status(400).json({ message: `field must be one of: ${VERIFIABLE_SECTIONS.join(', ')}` }); return; }
      const entry = onboarding.fieldVerifications.find((f) => f.field === field);
      if (entry) { entry.status = 'CORRECTION_REQUIRED'; entry.note = reason; entry.verifiedBy = actor.id; entry.verifiedByModel = actor.model; entry.verifiedAt = now; }
      else onboarding.fieldVerifications.push({ field, status: 'CORRECTION_REQUIRED', note: reason, verifiedBy: actor.id, verifiedByModel: actor.model, verifiedAt: now } as any);
    } else {
      if (!DOCUMENT_TYPES.includes(field)) { res.status(400).json({ message: `field must be one of: ${DOCUMENT_TYPES.join(', ')}` }); return; }
      const document = await IdentityDocument.findOne({ workspaceId, employeeId, documentType: field });
      if (!document) { res.status(404).json({ message: 'Document not found for this employee' }); return; }
      document.status = 'CORRECTION_REQUIRED';
      document.correctionReason = reason;
      document.verifiedBy = actor.id; document.verifiedByModel = actor.model; document.verifiedAt = now;
      await document.save();
    }

    onboarding.status = 'CORRECTION_REQUIRED';
    onboarding.history.push({ at: now, actorId: actor.id, actorModel: actor.model, actorName, action: 'correction_requested', detail: `${targetType}:${field} — ${reason}` } as any);
    await onboarding.save();
    await syncEmployeeOnboardingStatus(employeeId, onboarding.status);

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(actor.id),
      baseRecipientIds: [String(employeeId)],
      event: 'onboarding-correction-required',
      title: 'Correction needed on your onboarding',
      message: `${actorName} requested a correction: ${reason}`,
      link: `/dashboard/onboarding/me`,
    });

    res.json({ message: 'Correction requested', onboarding });
  } catch (err) {
    console.error('[onboarding/requestCorrection]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/onboarding/:employeeId/reject
// Body: { reason }
export async function rejectOnboarding(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;
    const { reason } = req.body;

    if (!(await assertReviewAccess(req, String(employeeId), String(workspaceId)))) {
      res.status(403).json({ message: "You don't have permission to review this employee" });
      return;
    }
    if (!reason || !String(reason).trim()) {
      res.status(400).json({ message: 'reason is required' });
      return;
    }

    const onboarding = await Onboarding.findOne({ workspaceId, employeeId });
    if (!onboarding) { res.status(404).json({ message: 'Onboarding record not found' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    onboarding.status = 'REJECTED';
    onboarding.rejectionReason = String(reason).trim();
    onboarding.reviewedBy = actor.id; onboarding.reviewedByModel = actor.model; onboarding.reviewedAt = now;
    onboarding.history.push({ at: now, actorId: actor.id, actorModel: actor.model, actorName, action: 'rejected', detail: reason } as any);
    await onboarding.save();
    await syncEmployeeOnboardingStatus(employeeId, onboarding.status);

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(actor.id),
      baseRecipientIds: [String(employeeId)],
      event: 'onboarding-rejected',
      title: 'Your onboarding was rejected',
      message: `${actorName} rejected your onboarding: ${reason}`,
      link: `/dashboard/onboarding/me`,
    });

    res.json({ message: 'Onboarding rejected', onboarding });
  } catch (err) {
    console.error('[onboarding/reject]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// POST /api/onboarding/:employeeId/approve
export async function approveOnboarding(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { employeeId } = req.params;

    if (!(await assertReviewAccess(req, String(employeeId), String(workspaceId)))) {
      res.status(403).json({ message: "You don't have permission to review this employee" });
      return;
    }

    const onboarding = await Onboarding.findOne({ workspaceId, employeeId });
    if (!onboarding) { res.status(404).json({ message: 'Onboarding record not found' }); return; }

    // Only something the employee has actually submitted can be approved (never a draft, or a rejected one).
    if (!(APPROVABLE_STATUSES as readonly string[]).includes(onboarding.status)) {
      res.status(400).json({ message: `Onboarding can't be approved while it is "${onboarding.status}" - the employee has to submit it first` });
      return;
    }

    // All four sections must be VERIFIED (not just PENDING/CORRECTION_REQUIRED).
    const unverifiedSections = onboarding.fieldVerifications.filter((f) => f.status !== 'VERIFIED');
    if (unverifiedSections.length) {
      res.status(400).json({ message: `All sections must be verified before approval. Still pending: ${unverifiedSections.map((f) => f.field).join(', ')}` });
      return;
    }

    // Mandatory documents (PAN, Aadhaar) must be VERIFIED; optional ones
    // (DL, Passport) are fine either VERIFIED or simply not uploaded.
    const documents = await IdentityDocument.find({ workspaceId, employeeId }).lean();
    const byType = new Map(documents.map((d) => [d.documentType, d]));
    const badMandatory = MANDATORY_DOCUMENT_TYPES.filter((t) => byType.get(t)?.status !== 'VERIFIED');
    if (badMandatory.length) {
      res.status(400).json({ message: `Mandatory documents must be verified before approval: ${badMandatory.join(', ')}` });
      return;
    }
    const badOptional = documents.filter((d) => !MANDATORY_DOCUMENT_TYPES.includes(d.documentType as any) && !['VERIFIED', 'NOT_APPLICABLE'].includes(d.status));
    if (badOptional.length) {
      res.status(400).json({ message: `These uploaded documents still need review: ${badOptional.map((d) => d.documentType).join(', ')}` });
      return;
    }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    onboarding.status = 'APPROVED';
    onboarding.reviewedBy = actor.id; onboarding.reviewedByModel = actor.model; onboarding.reviewedAt = now;
    onboarding.history.push({ at: now, actorId: actor.id, actorModel: actor.model, actorName, action: 'approved' } as any);
    await onboarding.save();
    await syncEmployeeOnboardingStatus(employeeId, onboarding.status);

    await createActivityNotification({
      workspaceId: String(workspaceId),
      actorId: String(actor.id),
      baseRecipientIds: [String(employeeId)],
      event: 'onboarding-approved',
      title: 'Onboarding approved',
      message: `${actorName} approved your onboarding — welcome aboard!`,
      link: `/dashboard/onboarding/me`,
    });

    res.json({ message: 'Onboarding approved', onboarding });
  } catch (err) {
    console.error('[onboarding/approve]', err);
    res.status(500).json({ message: 'Server error' });
  }
}