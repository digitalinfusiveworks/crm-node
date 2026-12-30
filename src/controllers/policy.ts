import { Request, Response } from 'express';
import Policy               from '../models/Policy';
import PolicyAcknowledgment  from '../models/PolicyAcknowledgment';
import TeamMember            from '../models/TeamMember';
import { createActivityNotification } from '../services/notificationService';

// Policies are for employees and Admins. Team members who are not employees (clients, vendors and other
// outside users) never see them, are not asked to acknowledge them and are not notified about them.
async function policyAudience(workspaceId: string, status: ('active' | 'pending')[]) {
  const members = await TeamMember.find({ invitedBy: workspaceId, status: { $in: status }, isDeleted: { $ne: true } })
    .select('name email role isEmployee')
    .populate('role', 'accessLevel');
  return members.filter((m) => m.isEmployee === true || (m.role as any)?.accessLevel === 'Admin');
}

async function canSeePolicies(memberId: string): Promise<boolean> {
  const member = await TeamMember.findById(memberId).select('role isEmployee').populate('role', 'accessLevel');
  return member?.isEmployee === true || (member?.role as any)?.accessLevel === 'Admin';
}

async function notifyPolicyAudience(workspaceId: string, actorId: string, note: { event: string; title: string; message: string; link: string }) {
  const members = await policyAudience(workspaceId, ['active', 'pending']);
  await createActivityNotification({
    ...note, workspaceId, actorId,
    baseRecipientIds: [workspaceId, ...members.map((m) => String(m._id))],
  });
}

// ─── Admin: Create Policy ──────────────────────────────────────────────────────
// POST /api/policies
export async function createPolicy(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const actorId = (req as any).userId;
    const { title, category, content } = req.body;

    if (!title || !category || !content) {
      res.status(400).json({ message: 'title, category and content are required' });
      return;
    }

    const policy = await Policy.create({
      workspaceId,
      title,
      category,
      content,
      isActive:  true,
      createdBy: actorId,
    });

    await notifyPolicyAudience(String(workspaceId), String(actorId), {
      event: 'policy-published',
      title: 'New policy requires your acknowledgment',
      message: `"${title}" was published and needs to be acknowledged`,
      link: `/dashboard/team/policies?openId=${policy._id}`,
    });

    res.status(201).json({ message: 'Policy created', policy });
  } catch (err: any) {
    console.error('[policy/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List Policies ──────────────────────────────────────────────────────────────
// GET /api/policies
// Owner → flat list (active + inactive), sorted by category, with acknowledgment counts.
// Member → active policies grouped by category, with per-policy acknowledged status.
export async function getPolicies(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;
    const memberId     = (req as any).userId;

    // Owner (or an Admin-accessLevel member) gets the admin-shaped response
    // (flat list, isActive/acknowledgedCount) that the View/Create Policy
    // pages render — same logic as getLeaveTypes. A plain "not owner"
    // check here would silently give Admin-level members the personal
    // acknowledgment view instead and their admin UI would show nothing.
    let isAdminView = accountType === 'owner';
    if (!isAdminView && accountType === 'member') {
      const member = await TeamMember.findById(memberId)
        .select('role')
        .populate('role', 'accessLevel');
      isAdminView = (member?.role as any)?.accessLevel === 'Admin';
    }

    if (isAdminView) {
      const policies = await Policy.find({ workspaceId }).sort({ category: 1, createdAt: -1 });

      const audience = await policyAudience(workspaceId, ['active']);
      const totalMembers = audience.length;
      const acks = await PolicyAcknowledgment.find({
        policyId: { $in: policies.map(p => p._id) }, teamMemberId: { $in: audience.map(m => m._id) },
      });

      // Only count acks that match the policy's *current* version — an edit invalidates older acks.
      const versionByPolicy = new Map(policies.map(p => [String(p._id), p.version]));
      const countMap = new Map<string, number>();
      for (const a of acks) {
        if (a.policyVersion === versionByPolicy.get(String(a.policyId))) {
          countMap.set(String(a.policyId), (countMap.get(String(a.policyId)) ?? 0) + 1);
        }
      }

      const result = policies.map(p => ({
        _id:               p._id,
        title:             p.title,
        category:          p.category,
        content:           p.content,
        isActive:          p.isActive,
        version:           p.version,
        createdAt:         p.createdAt,
        updatedAt:         p.updatedAt,
        acknowledgedCount: countMap.get(String(p._id)) ?? 0,
        totalMembers,
      }));

      res.json({ policies: result });
      return;
    }

    if (!(await canSeePolicies(memberId))) { res.json({ categories: [] }); return; }

    // Member: active policies grouped by category + my acknowledgment status
    const policies = await Policy.find({ workspaceId, isActive: true }).sort({ category: 1, createdAt: -1 });

    const myAcks = await PolicyAcknowledgment.find({
      teamMemberId: memberId,
      policyId: { $in: policies.map(p => p._id) },
    });
    const ackMap = new Map(myAcks.map(a => [String(a.policyId), a]));

    const grouped = new Map<string, any[]>();
    for (const p of policies) {
      const ack = ackMap.get(String(p._id));
      // Acknowledged only if the member's ack covers this policy's current version.
      // An edit bumps p.version, so a stale ack shows up as needing re-acknowledgment.
      const acknowledged = !!ack && ack.policyVersion === p.version;
      const entry = {
        _id:       p._id,
        title:     p.title,
        category:  p.category,
        content:   p.content,
        version:   p.version,
        createdAt: p.createdAt,
        acknowledged,
        acknowledgedAt:          acknowledged ? ack!.acknowledgedAt : null,
        needsReacknowledgment:   !!ack && !acknowledged,
      };
      if (!grouped.has(p.category)) grouped.set(p.category, []);
      grouped.get(p.category)!.push(entry);
    }

    const categories = Array.from(grouped.entries()).map(([category, items]) => ({
      category,
      policies: items,
    }));

    res.json({ categories });
  } catch (err: any) {
    console.error('[policy/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── List Distinct Categories ───────────────────────────────────────────────────
// GET /api/policies/categories
// Owner → categories across all policies (active + inactive). Member → active only.
export async function getPolicyCategories(req: Request, res: Response): Promise<void> {
  try {
    const accountType = (req as any).accountType;
    const workspaceId = (req as any).workspaceId;
    const memberId     = (req as any).userId;

    let isAdminView = accountType === 'owner';
    if (!isAdminView && accountType === 'member') {
      const member = await TeamMember.findById(memberId)
        .select('role')
        .populate('role', 'accessLevel');
      isAdminView = (member?.role as any)?.accessLevel === 'Admin';
    }

    if (!isAdminView && !(await canSeePolicies(memberId))) { res.json({ categories: [] }); return; }

    const filter: Record<string, any> = { workspaceId };
    if (!isAdminView) filter.isActive = true;

    const categories = await Policy.distinct('category', filter);
    res.json({ categories: categories.sort((a, b) => a.localeCompare(b)) });
  } catch (err: any) {
    console.error('[policy/categories]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: Update Policy ───────────────────────────────────────────────────────
// PUT /api/policies/:id
// Any change to title/category/content bumps the policy's version, which invalidates
// every existing acknowledgment — team members will see the policy as unacknowledged
// again next time they load it and must re-acknowledge. Toggling isActive alone does not.
export async function updatePolicy(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;
    const { title, category, content, isActive } = req.body;

    const policy = await Policy.findOne({ _id: req.params.id, workspaceId });
    if (!policy) {
      res.status(404).json({ message: 'Policy not found' });
      return;
    }

    const contentChanged =
      (title    != null && title    !== policy.title) ||
      (category != null && category !== policy.category) ||
      (content  != null && content  !== policy.content);

    if (title    != null) policy.title    = title;
    if (category != null) policy.category = category;
    if (content  != null) policy.content  = content;
    if (isActive != null) policy.isActive = isActive;

    if (contentChanged) {
      policy.version += 1;
    }

    await policy.save();

    if (contentChanged && policy.isActive) {
      await notifyPolicyAudience(String(workspaceId), String((req as any).userId), {
        event: 'policy-updated',
        title: 'Policy updated — re-acknowledgment required',
        message: `"${policy.title}" was updated and needs to be re-acknowledged`,
        link: `/dashboard/team/policies?openId=${policy._id}`,
      });
    }

    res.json({
      message: contentChanged
        ? 'Policy updated — team members must re-acknowledge'
        : 'Policy updated',
      policy,
      reacknowledgmentRequired: contentChanged,
    });
  } catch (err: any) {
    console.error('[policy/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: Deactivate Policy ────────────────────────────────────────────────────
// DELETE /api/policies/:id
// Soft delete — sets isActive to false so it disappears from the member view,
// keeping the record (and any acknowledgments) around for audit purposes.
export async function deletePolicy(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    const policy = await Policy.findOneAndUpdate(
      { _id: req.params.id, workspaceId },
      { $set: { isActive: false } },
      { returnDocument: 'after' }
    );

    if (!policy) {
      res.status(404).json({ message: 'Policy not found' });
      return;
    }

    res.json({ message: 'Policy deactivated', policy });
  } catch (err: any) {
    console.error('[policy/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Admin: Acknowledgment Status for a Policy ──────────────────────────────────
// GET /api/policies/:id/acknowledgments
export async function getPolicyAcknowledgments(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId;

    const policy = await Policy.findOne({ _id: req.params.id, workspaceId });
    if (!policy) {
      res.status(404).json({ message: 'Policy not found' });
      return;
    }

    const members = await policyAudience(workspaceId, ['active']);
    const acks = await PolicyAcknowledgment.find({ policyId: policy._id });
    const ackMap = new Map(acks.map(a => [String(a.teamMemberId), a]));

    const result = members.map(m => {
      const ack = ackMap.get(String(m._id));
      const acknowledged = !!ack && ack.policyVersion === policy.version;
      return {
        member:                { _id: m._id, name: m.name, email: m.email },
        acknowledged,
        acknowledgedAt:        acknowledged ? ack!.acknowledgedAt : null,
        // true when the member acknowledged an older version and hasn't re-acknowledged since
        pendingReacknowledgment: !!ack && !acknowledged,
      };
    });

    res.json({
      policy: { _id: policy._id, title: policy.title, category: policy.category, version: policy.version },
      total:  members.length,
      acknowledgedCount: result.filter(r => r.acknowledged).length,
      members: result,
    });
  } catch (err: any) {
    console.error('[policy/acknowledgments]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── Member: Acknowledge a Policy ────────────────────────────────────────────────
// POST /api/policies/:id/acknowledge
// One ack row per member per policy. If the member already acknowledged an older
// version, this updates that row in place (new version + timestamp) instead of
// rejecting it as a duplicate — that's how re-acknowledgment after an edit works.
export async function acknowledgePolicy(req: Request, res: Response): Promise<void> {
  try {
    const memberId    = (req as any).userId;
    const workspaceId = (req as any).workspaceId;

    if (!(await canSeePolicies(memberId))) {
      res.status(403).json({ message: 'Company policies are available to employees only' });
      return;
    }

    const policy = await Policy.findOne({ _id: req.params.id, workspaceId, isActive: true });
    if (!policy) {
      res.status(404).json({ message: 'Policy not found' });
      return;
    }

    const existing = await PolicyAcknowledgment.findOne({ policyId: policy._id, teamMemberId: memberId });
    if (existing) {
      if (existing.policyVersion === policy.version) {
        res.json({ message: 'Already acknowledged', acknowledgment: existing });
        return;
      }
      existing.policyVersion  = policy.version;
      existing.acknowledgedAt = new Date();
      await existing.save();
      res.json({ message: 'Policy re-acknowledged', acknowledgment: existing });
      return;
    }

    const acknowledgment = await PolicyAcknowledgment.create({
      workspaceId,
      policyId:      policy._id,
      teamMemberId:  memberId,
      policyVersion: policy.version,
    });

    res.status(201).json({ message: 'Policy acknowledged', acknowledgment });
  } catch (err: any) {
    if (err.code === 11000) {
      res.json({ message: 'Already acknowledged' });
      return;
    }
    console.error('[policy/acknowledge]', err);
    res.status(500).json({ message: 'Server error' });
  }
}