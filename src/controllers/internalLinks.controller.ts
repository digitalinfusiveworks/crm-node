import { Request, Response } from 'express';
import mongoose from 'mongoose';
import InternalLinkRule from '../models/InternalLinkRule';
import InternalLinkOpportunity from '../models/InternalLinkOpportunity';
import BlogPost from '../models/BlogPost';
import GlossaryTerm from '../models/GlossaryTerm';
import { normalizeInternalUrl } from '../utils/internalLinkUrl';
import { scanPost } from '../services/internalLinkScanner';

function normalizeAnchor(s: string): string {
  return (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// ─── Rule Library (guide § 5-7) ──────────────────────────────────────────

export async function listRules(req: Request, res: Response): Promise<void> {
  const { search = '', status } = req.query as { search?: string; status?: string };
  const filter: any = {};
  if (status) filter.status = status;
  if (search) {
    const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ anchorText: re }, { targetUrl: re }];
  }
  const rules = await InternalLinkRule.find(filter).sort({ createdAt: -1 }).lean();
  res.json({ rules });
}

export async function createRule(req: Request, res: Response): Promise<void> {
  const { anchorText, targetUrl, priority, maxLinksPerBlog, status, force } = req.body;

  // § 7.1 empty values
  if (!anchorText?.trim() || !targetUrl?.trim()) {
    res.status(400).json({ message: 'Anchor text and target URL are required.' });
    return;
  }

  // § 7.2 / 7.3 URL validation + external rejection
  const normalizedTarget = normalizeInternalUrl(targetUrl);
  if (normalizedTarget.isInvalid) {
    res.status(400).json({ message: 'Target URL is not a valid URL or path.' });
    return;
  }
  if (normalizedTarget.isExternal) {
    res.status(400).json({ message: 'Target URL must belong to this site. External URLs are not allowed for internal-link rules.' });
    return;
  }

  const anchorTextNormalized = normalizeAnchor(anchorText);

  // § 7.4 / 7.5 duplicate + conflict detection (archived rules don't count)
  const clashing = await InternalLinkRule.findOne({
    anchorTextNormalized,
    status: { $ne: 'archived' },
  }).lean();

  if (clashing) {
    if (clashing.targetUrl === normalizedTarget.normalized) {
      res.status(200).json({ message: 'This rule already exists.', duplicate: true, rule: clashing });
      return;
    }
    if (!force) {
      res.status(409).json({
        message: 'Conflict: this exact anchor text is already assigned to another URL.',
        conflict: true,
        existingRule: clashing,
      });
      return;
    }
  }

  const rule = await InternalLinkRule.create({
    anchorText: anchorText.trim(),
    anchorTextNormalized,
    targetUrl: normalizedTarget.normalized,
    priority: priority ?? 10,
    maxLinksPerBlog: maxLinksPerBlog ?? 1,
    status: status || 'active',
    createdBy: (req as any).userId,
  });

  res.status(201).json({ message: 'Rule created.', rule });
}

export async function updateRule(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  const { anchorText, targetUrl, priority, maxLinksPerBlog, force } = req.body;
  const rule = await InternalLinkRule.findById(id);
  if (!rule) { res.status(404).json({ message: 'Rule not found.' }); return; }

  if (targetUrl !== undefined) {
    const normalizedTarget = normalizeInternalUrl(targetUrl);
    if (normalizedTarget.isInvalid) { res.status(400).json({ message: 'Target URL is not a valid URL or path.' }); return; }
    if (normalizedTarget.isExternal) { res.status(400).json({ message: 'Target URL must belong to this site.' }); return; }
    // § 9 / § 104: changing the target never rewrites already-inserted links —
    // only NEW opportunities (from future scans) will use the new URL.
    rule.targetUrl = normalizedTarget.normalized;
  }

  if (anchorText !== undefined) {
    const anchorTextNormalized = normalizeAnchor(anchorText);
    if (anchorTextNormalized !== rule.anchorTextNormalized) {
      const clashing = await InternalLinkRule.findOne({
        _id: { $ne: rule._id },
        anchorTextNormalized,
        status: { $ne: 'archived' },
      }).lean();
      if (clashing && clashing.targetUrl !== rule.targetUrl && !force) {
        res.status(409).json({ message: 'Conflict: this exact anchor text is already assigned to another URL.', conflict: true, existingRule: clashing });
        return;
      }
    }
    rule.anchorText = anchorText.trim();
    rule.anchorTextNormalized = anchorTextNormalized;
  }

  if (priority !== undefined) rule.priority = priority;
  if (maxLinksPerBlog !== undefined) rule.maxLinksPerBlog = maxLinksPerBlog;

  await rule.save();
  res.json({ message: 'Rule updated.', rule });
}

export async function setRuleStatus(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  const { status } = req.body;
  if (!['active', 'paused', 'archived'].includes(status)) {
    res.status(400).json({ message: 'Invalid status.' });
    return;
  }
  const rule = await InternalLinkRule.findByIdAndUpdate(id, { status }, { returnDocument: 'after' });
  if (!rule) { res.status(404).json({ message: 'Rule not found.' }); return; }
  res.json({ message: 'Rule status updated.', rule });
}

// § 104: "Rule archive instead of destructive deletion" — DELETE archives, never hard-deletes.
export async function archiveRule(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  const rule = await InternalLinkRule.findByIdAndUpdate(id, { status: 'archived' }, { returnDocument: 'after' });
  if (!rule) { res.status(404).json({ message: 'Rule not found.' }); return; }
  res.json({ message: 'Rule archived.', rule });
}

// ─── Bulk status (Library "select all" buttons) ───────────────────────────
// Same effect as calling setRuleStatus / archiveRule once per rule, in a single request.
const MAX_BULK_IDS = 1000;

function parseBulkIds(body: any): { ids?: string[]; error?: string } {
  const raw = body?.ids;
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'Select at least one rule.' };
  if (raw.length > MAX_BULK_IDS) return { error: `Too many rules in one request (max ${MAX_BULK_IDS}).` };
  const ids = [...new Set(raw.map(String))];
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) return { error: 'One or more rule ids are invalid.' };
  return { ids };
}

// PATCH /rules/bulk-status  { ids, status: 'active' | 'paused' }   (needs internalLinks:update)
export async function bulkSetRuleStatus(req: Request, res: Response): Promise<void> {
  const { status } = req.body || {};
  if (!['active', 'paused'].includes(status)) {
    res.status(400).json({ message: "Invalid status. Use 'archived' via the bulk-archive endpoint." });
    return;
  }
  const { ids, error } = parseBulkIds(req.body);
  if (!ids) { res.status(400).json({ message: error }); return; }
  const result = await InternalLinkRule.updateMany({ _id: { $in: ids } }, { $set: { status } });
  res.json({ message: `${result.modifiedCount} rule(s) updated.`, matched: result.matchedCount, modified: result.modifiedCount });
}

// POST /rules/bulk-archive  { ids }   (needs internalLinks:delete) — archives, never hard-deletes
export async function bulkArchiveRules(req: Request, res: Response): Promise<void> {
  const { ids, error } = parseBulkIds(req.body);
  if (!ids) { res.status(400).json({ message: error }); return; }
  const result = await InternalLinkRule.updateMany({ _id: { $in: ids } }, { $set: { status: 'archived' } });
  res.json({ message: `${result.modifiedCount} rule(s) archived.`, matched: result.matchedCount, modified: result.modifiedCount });
}

// ─── Scanning ─────────────────────────────────────────────────────────────

export async function rescanPost(req: Request, res: Response): Promise<void> {
  const { postId } = req.params;
  
  let contentType: 'blog' | 'glossary' = 'blog';
  let exists = await BlogPost.exists({ _id: postId });
  if (!exists) {
    exists = await GlossaryTerm.exists({ _id: postId });
    if (!exists) { res.status(404).json({ message: 'Post not found.' }); return; }
    contentType = 'glossary';
  }
  const result = await scanPost(String(postId), contentType);
  res.json({ message: `Scan complete — ${result.created} new recommendation(s) found.`, ...result });
}

// ─── Blog editor: opportunities for one post (guide § Phase 3) ───────────

export async function listOpportunities(req: Request, res: Response): Promise<void> {
  const { postId } = req.params;
  const opportunities = await InternalLinkOpportunity.find({ postId }).sort({ createdAt: 1 }).lean();
  res.json({ opportunities });
}

export async function addOpportunity(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  const opp = await InternalLinkOpportunity.findById(id);
  if (!opp) { res.status(404).json({ message: 'Recommendation not found.' }); return; }
  if (opp.status !== 'pending') { res.status(400).json({ message: `Already ${opp.status}.` }); return; }

  const ContentModel: any = opp.contentType === 'glossary' ? GlossaryTerm : BlogPost;
  const post = await ContentModel.findById(opp.postId);
  if (!post) { res.status(404).json({ message: opp.contentType === 'glossary' ? 'Term not found.' : 'Post not found.' }); return; }

  // Re-locate the exact slice in the CURRENT content rather than trusting
  // stored offsets — if the writer edited this part of the post since the
  // scan, the slice won't be found (or won't be unique) and we refuse to
  // guess, per guide Test 7 (version conflict, no overwrite).
  const idx = post.content.indexOf(opp.matchSlice);
  const secondIdx = idx === -1 ? -1 : post.content.indexOf(opp.matchSlice, idx + 1);
  if (idx === -1 || secondIdx !== -1) {
    res.status(409).json({
      message: 'Content has changed since this recommendation was generated. Rescan the post and try again.',
    });
    return;
  }

  const anchorIdxInSlice = opp.matchSlice.indexOf(opp.anchorText);
  if (anchorIdxInSlice === -1) {
    res.status(409).json({ message: "Couldn't safely locate the anchor text — rescan the post and try again." });
    return;
  }
  const linkedSlice =
    opp.matchSlice.slice(0, anchorIdxInSlice) +
    `<a href="${opp.targetUrl}" data-il-rule="${opp.ruleId}">${opp.anchorText}</a>` +
    opp.matchSlice.slice(anchorIdxInSlice + opp.anchorText.length);

  post.content = post.content.slice(0, idx) + linkedSlice + post.content.slice(idx + opp.matchSlice.length);
  await post.save();

  opp.status = 'added';
  opp.linkedSlice = linkedSlice;
  opp.resolvedBy = (req as any).userId;
  opp.resolvedAt = new Date();
  opp.history.push({ action: 'added', by: (req as any).userId, at: new Date() });
  await opp.save();

  await InternalLinkRule.updateOne({ _id: opp.ruleId }, { $inc: { addedCount: 1 } });

  res.json({ message: 'Link added.', opportunity: opp, post: { _id: post._id, content: post.content } });
}

export async function rejectOpportunity(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  const opp = await InternalLinkOpportunity.findById(id);
  if (!opp) { res.status(404).json({ message: 'Recommendation not found.' }); return; }
  if (opp.status !== 'pending') { res.status(400).json({ message: `Already ${opp.status}.` }); return; }
  opp.status = 'rejected';
  opp.resolvedBy = (req as any).userId;
  opp.resolvedAt = new Date();
  opp.history.push({ action: 'rejected', by: (req as any).userId, at: new Date() });
  await opp.save();
  res.json({ message: 'Recommendation rejected for this blog.', opportunity: opp });
}

export async function skipOpportunity(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  const opp = await InternalLinkOpportunity.findById(id);
  if (!opp) { res.status(404).json({ message: 'Recommendation not found.' }); return; }
  if (opp.status !== 'pending') { res.status(400).json({ message: `Already ${opp.status}.` }); return; }
  opp.status = 'skipped';
  opp.history.push({ action: 'skipped', at: new Date() });
  await opp.save();
  res.json({ message: 'Recommendation skipped.', opportunity: opp });
}

export async function undoOpportunity(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  const opp = await InternalLinkOpportunity.findById(id);
  if (!opp) { res.status(404).json({ message: 'Recommendation not found.' }); return; }
  if (opp.status !== 'added' || !opp.linkedSlice) {
    res.status(400).json({ message: 'Only an added link can be undone.' });
    return;
  }

  const ContentModel: any = opp.contentType === 'glossary' ? GlossaryTerm : BlogPost;
  const post = await ContentModel.findById(opp.postId);
  if (!post) { res.status(404).json({ message: opp.contentType === 'glossary' ? 'Term not found.' : 'Post not found.' }); return; }

  const idx = post.content.indexOf(opp.linkedSlice);
  const secondIdx = idx === -1 ? -1 : post.content.indexOf(opp.linkedSlice, idx + 1);
  if (idx === -1 || secondIdx !== -1) {
    res.status(409).json({
      message: "Couldn't safely undo — this part of the post has changed since the link was added. Only the link insertion would have been removed; other edits are left untouched, but an unambiguous match is required first.",
    });
    return;
  }

  post.content = post.content.slice(0, idx) + opp.matchSlice + post.content.slice(idx + opp.linkedSlice.length);
  await post.save();

  opp.status = 'pending';
  opp.linkedSlice = undefined;
  opp.resolvedBy = undefined;
  opp.resolvedAt = undefined;
  opp.history.push({ action: 'undone', by: (req as any).userId, at: new Date() });
  await opp.save();

  await InternalLinkRule.updateOne({ _id: opp.ruleId }, { $inc: { addedCount: -1 } });

  res.json({ message: 'Link insertion undone.', opportunity: opp, post: { _id: post._id, content: post.content } });
}
