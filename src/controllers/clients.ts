import { Request, Response } from 'express';
import Client, { CLIENT_STATUSES, CLIENT_TIERS } from '../models/Client';
import Lead from '../models/Lead';
import Deal from '../models/Deal';
import mongoose from 'mongoose';
import User from '../models/User';
import TeamMember from '../models/TeamMember';
import { validatePhone } from '../utils/phone';
import { validateFileUpload } from '../config/fileUploads';
import { headObject, deleteObject, getPresignedDownloadUrl } from '../services/s3Service';
import { parseClientProfile } from '../services/clientProfile';
import { findClientForDeal, markDealConverted, linkDealToExistingClient } from '../services/dealConversion';
import { getDealAccessFilter } from './deals';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Lowercase + collapse whitespace — used only for duplicate-company matching. */
export function normalizeCompanyName(name: string): string {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Format a Date as "DD MMM YYYY, HH:MM" e.g. "14 Jun 2026, 09:32" */
function fmtDateTime(d: Date): string {
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())} ${months[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

function currentActor(req: Request): { id: any; model: 'User' | 'TeamMember' } {
  const accountType = (req as any).accountType;
  const workspaceId = (req as any).workspaceId ?? (req as any).userId;
  return {
    id: (req as any).userId ?? workspaceId,
    model: accountType === 'member' ? 'TeamMember' : 'User',
  };
}

async function resolveAccountManagerName(id?: any, model?: string) {
  if (!id || !model) return null;
  if (model === 'User') {
    const u = await User.findById(id).select('name jobTitle').lean();
    return u ? { _id: u._id, name: u.name, role: u.jobTitle } : null;
  }
  const m = await TeamMember.findById(id).select('name role').populate('role', 'name').lean();
  return m ? { _id: m._id, name: m.name, role: (m.role as any)?.name } : null;
}

/**
 * Attaches the resolved `accountManager` (name/role, looked up from
 * accountManagerId + accountManagerModel) onto a lean client object.
 *
 * NOTE: previously this function computed `accountManager` and never
 * returned anything, so every caller (list/create/update/get/status/link/
 * activity/comments) resolved to `client: undefined` in its response. That
 * shipped `undefined`/`null` clients to the frontend, which is what was
 * crashing the Clients page and drawer. Must always return the enriched
 * object.
 */
async function enrichClient(client: any) {
  const accountManager = await resolveAccountManagerName(client.accountManagerId, client.accountManagerModel);
  const logoUrl = await resolveLogoUrl(client.logoKey);
  return { ...client, accountManager, logoUrl };
}

/**
 * The bucket is private, so `logoKey` alone isn't renderable — every read
 * mints a fresh short-lived presigned GET URL from it. Returns null when
 * there's no logo, and also swallows a missing/expired object instead of
 * failing the whole client response (e.g. the object was deleted directly
 * in S3 out of band).
 */
async function resolveLogoUrl(logoKey?: string | null): Promise<string | null> {
  if (!logoKey) return null;
  try {
    return await getPresignedDownloadUrl({ key: logoKey });
  } catch (err) {
    console.error('[clients/resolveLogoUrl]', err);
    return null;
  }
}


async function assertValidLogoUpload(key: string): Promise<void> {
  const head = await headObject(key);
  if (!head) throw 'Logo upload not found in S3 yet — make sure the upload completed';
  const validationError = validateFileUpload('companyLogo', head.contentType || '', head.sizeBytes);
  if (validationError) throw validationError;
}

async function findActiveDuplicate(workspaceId: string, companyNameKey: string, excludeId?: string) {
  const filter: Record<string, any> = { workspaceId, companyNameKey, isDeleted: false };
  if (excludeId) filter._id = { $ne: excludeId };
  return Client.findOne(filter).lean();
}

// ─── CREATE (manual) ────────────────────────────────────────────────────────
export async function createClient(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    if (!workspaceId) { res.status(401).json({ message: 'Unauthorized' }); return; }

    const {
      companyName, legalName, industry, companySize, website, linkedIn,
      contactName, contactDesignation, contactEmail, contactPhone, contactCountryIso,
      accountManagerId, accountManagerModel, clientTier, tags, notes,
      sourceLeadId, sourceDealId, linkToExisting, force, logoKey,
    } = req.body;

    if (!companyName || !String(companyName).trim()) {
      res.status(400).json({ message: 'companyName is required' });
      return;
    }
    if (clientTier && !CLIENT_TIERS.includes(clientTier)) {
      res.status(400).json({ message: `clientTier must be one of: ${CLIENT_TIERS.join(', ')}` });
      return;
    }

    if (logoKey) {
      try {
        await assertValidLogoUpload(logoKey);
      } catch (validationError) {
        res.status(400).json({ message: String(validationError) });
        return;
      }
    }

  
    // Contact phone is optional on a client, so only validate the length-against-
    // country rule when a number was actually given (mirrors leads/deals create).
    if (contactPhone) {
      const phoneCheck = validatePhone(contactCountryIso, contactPhone);
      if (!phoneCheck.valid) {
        res.status(400).json({ message: phoneCheck.message });
        return;
      }
    }

    const parsed = parseClientProfile(req.body);
    if (!parsed.ok) { res.status(400).json({ message: parsed.message }); return; }

    const companyNameKey = normalizeCompanyName(companyName);

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);

    // Converting a Won deal: the caller must be able to see the deal, it must
    // actually be won, and it can only become a client once.
    let sourceDeal: any = null;
    if (sourceDealId) {
      if (!mongoose.isValidObjectId(sourceDealId)) { res.status(400).json({ message: 'sourceDealId is not valid' }); return; }
      const dealAccess = await getDealAccessFilter(req, String(workspaceId));
      sourceDeal = await Deal.findOne({ _id: sourceDealId, workspaceId, isDeleted: { $ne: true }, ...dealAccess });
      if (!sourceDeal) { res.status(400).json({ message: 'sourceDealId not found in your workspace' }); return; }
      if (sourceDeal.stage !== 'won') {
        res.status(400).json({ message: 'Only a won deal can be converted to a client' });
        return;
      }
      const already = await findClientForDeal(workspaceId, sourceDeal);
      if (already) {
        res.status(409).json({
          message: 'This deal has already been converted to a client',
          alreadyConverted: true,
          client: await enrichClient(already),
        });
        return;
      }
    }

    if (!force) {
      const duplicate = await findActiveDuplicate(String(workspaceId), companyNameKey);
      if (duplicate) {
        // "Link deal to existing client" — same company already in the directory,
        // so attach this deal to it rather than creating a second record.
        if (sourceDeal && linkToExisting) {
          const linked = await linkDealToExistingClient(duplicate._id, sourceDeal, actorName);
          if (linked) {
            res.status(200).json({ message: 'Deal linked to the existing client', linked: true, client: await enrichClient(linked.toObject()) });
            return;
          }
        }
        res.status(200).json({
          message: 'A client with this company name already exists',
          duplicate: true,
          existingClient: await enrichClient(duplicate),
        });
        return;
      }
    }

    let resolvedSourceLeadId: any = null;
    if (sourceLeadId) {
      const lead = await Lead.findOne({ _id: sourceLeadId, workspaceId }).select('_id').lean();
      if (!lead) { res.status(400).json({ message: 'sourceLeadId not found in your workspace' }); return; }
      resolvedSourceLeadId = lead._id;
    }

    const now = new Date();

    const client = await Client.create({
      workspaceId,
      companyName: String(companyName).trim(),
      companyNameKey,
      legalName, industry, companySize, website, linkedIn,
      contactName, contactDesignation, contactEmail, contactPhone,
      contactCountryIso: contactPhone ? contactCountryIso : undefined,
      accountManagerId:    accountManagerId || null,
      accountManagerModel: accountManagerId ? (accountManagerModel || 'User') : null,
      logoKey: logoKey || null,
      clientTier: clientTier || 'Standard',
      status: 'Active',
      clientSince: now,
      sourceLeadId: resolvedSourceLeadId ?? sourceDeal?.fromLeadId ?? null,
      sourceDealId: sourceDeal?._id ?? null,
      tags: Array.isArray(tags) ? tags : [],
      notes,
      ...parsed.profile,
      lastActivityAt: now,
      activity: [{
        at:    now,
        text:  sourceDeal
          ? `Client created from won deal "${sourceDeal.dealName || sourceDeal.company}" by ${actorName} on ${fmtDateTime(now)}`
          : `Client created manually by ${actorName} on ${fmtDateTime(now)}`,
        actor: actorName,
        type:  'created',
      }],
    });

    if (sourceDeal) {
      // The client already exists at this point — a failure stamping the deal must not
      // fail the request (the sourceDealId lookup in findClientForDeal still finds it).
      try {
        await markDealConverted(sourceDeal, client, actorName, 'created');
      } catch (linkErr) {
        console.error('[clients/create] could not stamp deal with clientId', linkErr);
      }
    }

    res.status(201).json({ message: 'Client created', client: await enrichClient(client.toObject()) });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A client with this company name already exists' });
      return;
    }
    console.error('[clients/create]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── LIST ─────────────────────────────────────────────────────────────────
export async function listClients(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { q, status, industry, clientTier, accountManagerId, sort } = req.query;

    const filter: Record<string, any> = { workspaceId, isDeleted: { $ne: true } };

    if (status) {
      if (!CLIENT_STATUSES.includes(String(status) as any)) {
        res.status(400).json({ message: `status must be one of: ${CLIENT_STATUSES.join(', ')}` });
        return;
      }
      filter.status = String(status);
    }
    if (industry) filter.industry = new RegExp(String(industry), 'i');
    if (clientTier) filter.clientTier = String(clientTier);
    if (accountManagerId) filter.accountManagerId = String(accountManagerId);
    if (q) {
      const qStr = String(q);
      filter.$or = [
        { companyName:  new RegExp(qStr, 'i') },
        { contactName:  new RegExp(qStr, 'i') },
        { contactEmail: new RegExp(qStr, 'i') },
      ];
    }

    const sortMap: Record<string, any> = {
      recent:      { lastActivityAt: -1 },
      clientSince: { clientSince: -1 },
      name:        { companyName: 1 },
    };
    const sortBy = sortMap[String(sort)] || sortMap.recent;

    const clients = await Client.find(filter).sort(sortBy).lean();
    const enriched = await Promise.all(clients.map(enrichClient));

    res.json({ total: enriched.length, clients: enriched });
  } catch (err) {
    console.error('[clients/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── GET SINGLE ───────────────────────────────────────────────────────────
export async function getClient(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } }).lean();
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }
    res.json({ client: await enrichClient(client) });
  } catch (err) {
    console.error('[clients/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── UPDATE ───────────────────────────────────────────────────────────────
export async function updateClient(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }

    const {
      companyName, legalName, industry, companySize, website, linkedIn,
      contactName, contactDesignation, contactEmail, contactPhone, contactCountryIso,
      accountManagerId, accountManagerModel, clientTier, tags, notes, force, logoKey,
    } = req.body;

    if (clientTier && !CLIENT_TIERS.includes(clientTier)) {
      res.status(400).json({ message: `clientTier must be one of: ${CLIENT_TIERS.join(', ')}` });
      return;
    }

  
    if (logoKey !== undefined && logoKey !== client.logoKey) {
      if (logoKey) {
        try {
          await assertValidLogoUpload(logoKey);
        } catch (validationError) {
          res.status(400).json({ message: String(validationError) });
          return;
        }
      }
     
      if (client.logoKey) {
        try { await deleteObject(client.logoKey); } catch (err) { console.error('[clients/update] old logo cleanup failed', err); }
      }
      client.logoKey = logoKey || null;
    }

 

    // Same as create: contact phone is optional, so only validate when a
    // non-empty number was sent in this update.
    if (contactPhone) {
      const phoneCheck = validatePhone(contactCountryIso, contactPhone);
      if (!phoneCheck.valid) {
        res.status(400).json({ message: phoneCheck.message });
        return;
      }
    }

    const parsed = parseClientProfile(req.body);
    if (!parsed.ok) { res.status(400).json({ message: parsed.message }); return; }

    const changed: string[] = [];

    if (companyName != null && String(companyName).trim() && String(companyName).trim() !== client.companyName) {
      const newKey = normalizeCompanyName(companyName);
      if (newKey !== client.companyNameKey && !force) {
        const duplicate = await findActiveDuplicate(String(workspaceId), newKey, String(client._id));
        if (duplicate) {
          res.status(200).json({
            message: 'Another client already uses this company name',
            duplicate: true,
            existingClient: await enrichClient(duplicate),
          });
          return;
        }
      }
      client.companyName    = String(companyName).trim();
      client.companyNameKey = newKey;
      changed.push('company name');
    }

    if (legalName    != null) client.legalName    = legalName;
    if (industry     != null) client.industry     = industry;
    if (companySize  != null) client.companySize  = companySize;
    if (website      != null) client.website      = website;
    if (linkedIn     != null) client.linkedIn     = linkedIn;
    if (contactName  != null) client.contactName  = contactName;
    if (contactDesignation != null) client.contactDesignation = contactDesignation;
    if (contactEmail != null) client.contactEmail = contactEmail;
    if (contactPhone != null) {
      // Cleared to empty: drop the country too, so a blank phone never
      // leaves a stale contactCountryIso behind.
      client.contactPhone      = contactPhone || undefined;
      client.contactCountryIso = contactPhone ? contactCountryIso : undefined;
      changed.push('contact phone');
    }
    if (clientTier   != null) { client.clientTier = clientTier; changed.push(`tier → ${clientTier}`); }
    if (Array.isArray(tags))  client.tags = tags;
    if (notes        != null) client.notes = notes;
    // Lead/deal-style profile fields (address, WhatsApp, prefs, socials, custom fields …).
    // Only keys present in the body are touched.
    Object.assign(client, parsed.profile);

    if (accountManagerId !== undefined) {
      client.accountManagerId    = accountManagerId || null;
      client.accountManagerModel = accountManagerId ? (accountManagerModel || 'User') : null;
      changed.push('account manager');
    }

   

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();
    client.lastActivityAt = now;
    client.activity.unshift({
      at:    now,
      text:  `Updated ${changed.length ? changed.join(', ') : 'details'} on ${fmtDateTime(now)}`,
      actor: actorName,
      type:  'updated',
    } as any);

    await client.save();
    res.json({ message: 'Client updated', client: await enrichClient(client.toObject()) });
  } catch (err: any) {
    if (err?.code === 11000) {
      res.status(409).json({ message: 'A client with this company name already exists' });
      return;
    }
    console.error('[clients/update]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── UPDATE STATUS ────────────────────────────────────────────────────────
export async function updateClientStatus(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const status = String(req.body.status || '');
    if (!CLIENT_STATUSES.includes(status as any)) {
      res.status(400).json({ message: `status must be one of: ${CLIENT_STATUSES.join(', ')}` });
      return;
    }

    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }

    if (client.status === status) {
      res.json({ message: 'No change', client: await enrichClient(client.toObject()) });
      return;
    }

    const prevStatus = client.status;
    client.status = status as any;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();
    client.lastActivityAt = now;
    client.activity.unshift({
      at:    now,
      text:  `Status changed from ${prevStatus} to ${status} on ${fmtDateTime(now)} by ${actorName}`,
      actor: actorName,
      type:  'status_changed',
    } as any);

    await client.save();
    res.json({ message: 'Client status updated', client: await enrichClient(client.toObject()) });
  } catch (err) {
    console.error('[clients/updateStatus]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── LINK AN EXISTING LEAD ──────────────────────────────────────────────────
export async function linkLead(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { leadId } = req.body;
    if (!leadId) { res.status(400).json({ message: 'leadId is required' }); return; }

    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }

    const lead = await Lead.findOne({ _id: leadId, workspaceId }).select('_id name company').lean();
    if (!lead) { res.status(404).json({ message: 'Lead not found in your workspace' }); return; }

    client.sourceLeadId = lead._id as any;

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();
    client.lastActivityAt = now;
    client.activity.unshift({
      at:    now,
      text:  `Linked to lead "${lead.name}" on ${fmtDateTime(now)} by ${actorName}`,
      actor: actorName,
      type:  'linked',
    } as any);

    await client.save();
    res.json({ message: 'Lead linked', client: await enrichClient(client.toObject()) });
  } catch (err) {
    console.error('[clients/linkLead]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── ADD ACTIVITY (manual note on the timeline) ────────────────────────────
export async function addActivity(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text || !String(text).trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();
    client.lastActivityAt = now;
    client.activity.unshift({ at: now, text: String(text).trim(), actor: actorName, type: 'note' } as any);

    await client.save();
    res.status(201).json({ message: 'Activity added', client: await enrichClient(client.toObject()) });
  } catch (err) {
    console.error('[clients/addActivity]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── COMMENTS ─────────────────────────────────────────────────────────────
export async function addComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text || !String(text).trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }

    const actor = currentActor(req);
    const actorName = await resolveActorName(actor.id, actor.model);
    const now = new Date();

    client.comments.push({
      text: String(text).trim(),
      authorId: actor.id,
      authorModel: actor.model,
      authorName: actorName,
      createdAt: now,
      editedAt: null,
    } as any);

    client.lastActivityAt = now;
    client.activity.unshift({ at: now, text: `${actorName} added a comment on ${fmtDateTime(now)}`, actor: actorName, type: 'note' } as any);

    await client.save();
    res.status(201).json({ message: 'Comment added', client: await enrichClient(client.toObject()) });
  } catch (err) {
    console.error('[clients/addComment]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function updateComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const { text } = req.body;
    if (!text || !String(text).trim()) { res.status(400).json({ message: 'text is required' }); return; }

    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }

    const comment = (client.comments as any).id(req.params.commentId);
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actor = currentActor(req);
    if (String(comment.authorId) !== String(actor.id)) {
      res.status(403).json({ message: 'Only the comment author can edit this comment' });
      return;
    }

    comment.text = String(text).trim();
    comment.editedAt = new Date();
    await client.save();
    res.json({ message: 'Comment updated', client: await enrichClient(client.toObject()) });
  } catch (err) {
    console.error('[clients/updateComment]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function deleteComment(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const client = await Client.findOne({ _id: req.params.id, workspaceId, isDeleted: { $ne: true } });
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }

    const comment = (client.comments as any).id(req.params.commentId);
    if (!comment) { res.status(404).json({ message: 'Comment not found' }); return; }

    const actor = currentActor(req);
    if (String(comment.authorId) !== String(actor.id)) {
      res.status(403).json({ message: 'Only the comment author can delete this comment' });
      return;
    }

    comment.deleteOne();
    await client.save();
    res.json({ message: 'Comment deleted', client: await enrichClient(client.toObject()) });
  } catch (err) {
    console.error('[clients/deleteComment]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

// ─── DELETE (soft) ────────────────────────────────────────────────────────
export async function deleteClient(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId = (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    const client = await Client.findOneAndUpdate(
      { _id: req.params.id, workspaceId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!client) { res.status(404).json({ message: 'Client not found' }); return; }
    res.json({ message: 'Client deleted' });
  } catch (err) {
    console.error('[clients/delete]', err);
    res.status(500).json({ message: 'Server error' });
  }
}