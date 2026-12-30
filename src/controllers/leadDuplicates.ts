import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Lead from '../models/Lead';
import Watch from '../models/Watch';
import { resolveOwnerName } from './leads';
import { sendErrorResponse } from '../utils/errorResponse';

// ─── Feature #33 — Lead Duplicate Detection & Merge ────────────────────────
// Detection matches leads within a workspace on three independent signals —
// emailKey / phoneKey / nameCompanyKey (all computed in a Lead.pre('save')
// hook — see models/Lead.ts). A lightweight union-find groups leads that
// share ANY of those signals into one cluster, so if A matches B by email
// and B matches C by phone, all three surface together as one group instead
// of two separate pairs.

type LeadLean = {
  _id: any;
  name: string;
  company?: string;
  email?: string;
  phone?: string;
  status?: string;
  ownerId?: any;
  assignedToId?: any;
  emailKey?: string | null;
  phoneKey?: string | null;
  nameCompanyKey?: string | null;
  createdAt?: Date;
};

class DisjointSet {
  private parent = new Map<string, string>();

  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    const p = this.parent.get(x)!;
    if (p === x) return x;
    const root = this.find(p);
    this.parent.set(x, root);
    return root;
  }

  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

// ─── GET /api/leads/duplicates ──────────────────────────────────────────────

export async function getLeadDuplicates(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;

    const leads = (await Lead.find({
      workspaceId,
      isDeleted: false,
      $or: [
        { emailKey: { $ne: null } },
        { phoneKey: { $ne: null } },
        { nameCompanyKey: { $ne: null } },
      ],
    })
      .select('_id name company email phone status ownerId assignedToId emailKey phoneKey nameCompanyKey createdAt')
      .lean()) as unknown as LeadLean[];

    const dsu = new DisjointSet();
    const matchReasonByLead = new Map<string, Set<string>>();

    function groupBy(keyFn: (l: LeadLean) => string | null | undefined, reason: string) {
      const buckets = new Map<string, string[]>();
      for (const lead of leads) {
        const key = keyFn(lead);
        if (!key) continue;
        const id = String(lead._id);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key)!.push(id);
      }
      for (const ids of buckets.values()) {
        if (ids.length < 2) continue;
        for (let i = 1; i < ids.length; i++) dsu.union(ids[0], ids[i]);
        for (const id of ids) {
          if (!matchReasonByLead.has(id)) matchReasonByLead.set(id, new Set());
          matchReasonByLead.get(id)!.add(reason);
        }
      }
    }

    groupBy(l => l.emailKey, 'email');
    groupBy(l => l.phoneKey, 'phone');
    groupBy(l => l.nameCompanyKey, 'name + company');

    const clusters = new Map<string, LeadLean[]>();
    for (const lead of leads) {
      const id = String(lead._id);
      if (!matchReasonByLead.has(id)) continue; // never matched anything — not a duplicate candidate
      const root = dsu.find(id);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root)!.push(lead);
    }

    const groups = Array.from(clusters.values())
      .filter(members => members.length > 1)
      .map(members => {
        const reasons = new Set<string>();
        for (const m of members) {
          const r = matchReasonByLead.get(String(m._id));
          if (r) r.forEach(x => reasons.add(x));
        }
        return {
          matchedOn: Array.from(reasons),
          count: members.length,
          leads: members.sort((a, b) =>
            new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
          ),
        };
      })
      .sort((a, b) => b.count - a.count);

    res.json({ groups, groupCount: groups.length });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leadDuplicates/detect]');
  }
}

// ─── POST /api/leads/merge ──────────────────────────────────────────────────
// body: { primaryLeadId, duplicateLeadIds: string[] }
// The primary lead survives; every duplicate is soft-deleted with
// mergedIntoLeadId pointing at the primary. Blank fields on the primary are
// backfilled from duplicates (first non-empty value wins, in the order
// duplicateLeadIds was given); tags are unioned; activity and comments from
// every duplicate are appended onto the primary so the full history survives
// in one place.

export async function mergeLeads(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { primaryLeadId, duplicateLeadIds } = req.body as {
      primaryLeadId?: string;
      duplicateLeadIds?: string[];
    };

    if (!primaryLeadId || !Array.isArray(duplicateLeadIds) || duplicateLeadIds.length === 0) {
      res.status(400).json({ message: 'primaryLeadId and a non-empty duplicateLeadIds array are required' });
      return;
    }
    if (duplicateLeadIds.includes(primaryLeadId)) {
      res.status(400).json({ message: 'primaryLeadId cannot also appear in duplicateLeadIds' });
      return;
    }

    const primary = await Lead.findOne({ _id: primaryLeadId, workspaceId, isDeleted: false });
    if (!primary) {
      res.status(404).json({ message: 'Primary lead not found' });
      return;
    }

    const duplicates = await Lead.find({
      _id: { $in: duplicateLeadIds },
      workspaceId,
      isDeleted: false,
    });
    if (duplicates.length !== duplicateLeadIds.length) {
      res.status(404).json({ message: 'One or more duplicate leads were not found' });
      return;
    }

    const actorId = (req as any).userId ?? workspaceId;
    const accountType = (req as any).accountType;
    const actorInfo = await resolveOwnerName(actorId, accountType === 'member' ? 'TeamMember' : 'User');
    const actorName = actorInfo?.name || 'Someone';

    // Fields eligible for "fill the primary's blanks from a duplicate" —
    // scalar, non-relational fields only. Ownership/assignment/status are
    // deliberately left untouched: merging should not silently reassign a
    // lead someone is actively working.
    const fillableFields: Array<keyof typeof primary> = [
      'email', 'phone', 'countryIso', 'whatsapp', 'whatsappCountryIso',
      'title', 'company', 'companyWebsite', 'industry', 'department',
      'preferredLanguage', 'value', 'notes',
    ] as any;

    for (const dup of duplicates) {
      for (const field of fillableFields) {
        const primaryVal = (primary as any)[field];
        const dupVal = (dup as any)[field];
        if ((primaryVal === undefined || primaryVal === null || primaryVal === '') && dupVal) {
          (primary as any)[field] = dupVal;
        }
      }

      // Union tags
      primary.tags = Array.from(new Set([...(primary.tags || []), ...(dup.tags || [])]));

      // Merge customFields (by key, primary wins on conflict)
      const existingKeys = new Set((primary.customFields || []).map(cf => cf.key));
      for (const cf of dup.customFields || []) {
        if (!existingKeys.has(cf.key)) {
          primary.customFields.push(cf);
          existingKeys.add(cf.key);
        }
      }

      // Carry over full activity + comment history so nothing is lost
      primary.activity.push(
        ...(dup.activity || []).map(a => ({
          at: a.at,
          text: `[from merged lead "${dup.name}"] ${a.text}`,
          actor: a.actor,
          type: a.type,
        }))
      );
      primary.comments.push(
        ...(dup.comments || []).map(c => ({
          _id: new mongoose.Types.ObjectId(),
          text: c.text,
          authorId: c.authorId,
          authorModel: c.authorModel,
          authorName: c.authorName,
          createdAt: c.createdAt,
          editedAt: c.editedAt,
        }))
      );

      // Migrate Follow/Watch rows onto the primary, de-duplicating anyone
      // already watching both (unique index is {module, entityId, userId}).
      const dupWatches = await Watch.find({ module: 'lead', entityId: dup._id });
      for (const w of dupWatches) {
        await Watch.findOneAndUpdate(
          { module: 'lead', entityId: primary._id, userId: w.userId },
          { $setOnInsert: { workspaceId: w.workspaceId, userId: w.userId, module: 'lead', entityId: primary._id } },
          { upsert: true }
        );
      }
      await Watch.deleteMany({ module: 'lead', entityId: dup._id });

      // Mark the duplicate merged-away
      dup.isDeleted = true;
      dup.deletedAt = new Date();
      dup.mergedIntoLeadId = primary._id;
      dup.activity.push({
        at: new Date(),
        text: `Merged into lead "${primary.name}" by ${actorName}`,
        actor: actorName,
        type: 'updated',
      });
      // validateModifiedOnly: legacy leads can carry stale enum values
      // (e.g. an old `status`/`source` value that predates a later enum
      // change) on fields this merge never touches. Full-document
      // validation would re-check those untouched fields and block an
      // otherwise-valid merge, so only validate what we actually changed.
      await dup.save({ validateModifiedOnly: true });
    }

    primary.activity.push({
      at: new Date(),
      text: `Merged ${duplicates.length} duplicate lead(s) into this record: ${duplicates.map(d => `"${d.name}"`).join(', ')} — by ${actorName}`,
      actor: actorName,
      type: 'updated',
    });
    await primary.save({ validateModifiedOnly: true });

    res.json({ message: `Merged ${duplicates.length} lead(s) into "${primary.name}"`, lead: primary });
  } catch (err: any) {
    sendErrorResponse(res, err, '[leadDuplicates/merge]');
  }
}