import * as cheerio from 'cheerio';
import BlogPost from '../models/BlogPost';
import GlossaryTerm from '../models/GlossaryTerm';
import InternalLinkRule, { IInternalLinkRule } from '../models/InternalLinkRule';
import InternalLinkOpportunity, { OpportunityContentType } from '../models/InternalLinkOpportunity';
import { normalizeInternalUrl } from '../utils/internalLinkUrl';

/**
 * Internal Link Assistant — Opportunity Scanner.
 * See internal-link-assistant-developer-guide.md § 10-17.
 *
 * SCOPE NOTE (read before extending): this scanner matches anchor phrases
 * within a single DOM text node. An anchor phrase split across inline tags
 * (e.g. "<b>CRM</b> software") will not be found. This covers the large
 * majority of real prose but is a deliberate v1 simplification — the guide's
 * full spec (§ 10) calls for a general DOM-aware matcher; multi-node phrase
 * matching would need a text-run-merging pass this scope doesn't include.
 *
 * Elements never scanned (§ 11-12): <a>, <script>, <style>, <code>, <pre>,
 * <textarea>, and their descendants.
 */

const EXCLUDED_TAGS = new Set(['a', 'script', 'style', 'code', 'pre', 'textarea']);
const CONTEXT_PAD = 40; // chars of surrounding text captured on each side of a match

/** Escapes text for HTML. The review panel renders contextSnippet as HTML, so article text must not stay live markup. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The review-panel snippet: surrounding text with the anchor wrapped in <mark>. Everything but the <mark> tags is escaped. */
export function buildContextSnippet(before: string, anchor: string, after: string): string {
  return `${escapeHtml(before)}<mark>${escapeHtml(anchor)}</mark>${escapeHtml(after)}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True if `word` boundaries sit at chars, not letters/digits/underscore — approximates the guide's word-boundary + Unicode-aware requirement. */
function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[\p{L}\p{N}_]/u.test(ch);
}

interface RawMatch {
  start: number; // offset within the text node's string
  end: number;
  rule: IInternalLinkRule;
  anchorAsMatched: string;
}

/** Find every non-overlapping match of `rule.anchorText` in `text`, longest-anchor-first already guaranteed by caller's rule ordering. */
function findMatches(text: string, rule: IInternalLinkRule, claimed: boolean[]): RawMatch[] {
  const pattern = new RegExp(escapeRegExp(rule.anchorText), 'giu');
  const out: RawMatch[] = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text))) {
    const start = m.index;
    const end = start + m[0].length;
    const before = text[start - 1];
    const after = text[end];
    if (isWordChar(before) || isWordChar(after)) continue; // not a whole-word match — e.g. "CRM softwares"
    let overlaps = false;
    for (let i = start; i < end; i++) {
      if (claimed[i]) { overlaps = true; break; }
    }
    if (overlaps) continue;
    for (let i = start; i < end; i++) claimed[i] = true;
    out.push({ start, end, rule, anchorAsMatched: m[0] });
  }
  return out;
}

export interface ScanResult {
  created: number;
  skippedExisting: number;
  /** New recommendations per rule id — lets bulk tools show which rules are noisy. */
  byRule?: Record<string, number>;
}

export interface ScanOptions {
  /** Work out what WOULD be created and return the counts, without writing anything. */
  dryRun?: boolean;
}

/**
 * Scans one blog post's or glossary term's content against all active rules
 * and creates pending Opportunity docs for new, valid matches. Safe to call
 * repeatedly (re-scans) — never duplicates an opportunity already recorded
 * for the same rule + exact matched slice on this post/term, satisfying the
 * guide's "newly published/updated blogs should automatically receive newly
 * discovered recommendations" (§ 1.7) without spamming duplicates.
 *
 * `contentType` defaults to 'blog' so every existing call site (and every
 * Opportunity row created before this field existed) keeps behaving exactly
 * as before. Pass 'glossary' to scan a GlossaryTerm instead — same rules,
 * same matching logic, just a different source collection and URL prefix.
 */
export async function scanPost(contentId: string, contentType: OpportunityContentType = 'blog', options: ScanOptions = {}): Promise<ScanResult> {
  const Model: any = contentType === 'glossary' ? GlossaryTerm : BlogPost;
  const urlPrefix = contentType === 'glossary' ? '/glossary' : '/blog';

  const post = await Model.findById(contentId).lean();
  if (!post) return { created: 0, skippedExisting: 0 };

  const rules = await InternalLinkRule.find({ status: 'active' }).sort({ /* longest anchor first, § 15 */ }).lean();
  // Sort in JS since Mongo can't sort by string length directly without an aggregation stage.
  const sortedRules = [...rules].sort((a, b) => b.anchorText.length - a.anchorText.length);
  if (sortedRules.length === 0) return { created: 0, skippedExisting: 0 };

  const selfUrl = `${urlPrefix}/${post.slug}`;
  const $ = cheerio.load(`<div id="il-root">${post.content || ''}</div>`, { xmlMode: false });

  // Existing target detection (§ 17): don't recommend a link to a URL that's
  // already linked somewhere in this post — UNLESS every existing link to
  // that URL is one WE already approved ourselves (tracked in the
  // InternalLinkOpportunity collection).
  //
  // IMPORTANT: this deliberately does NOT rely on the data-il-rule attribute
  // embedded at insertion time (see addOpportunity). Rich-text editors like
  // Tiptap only preserve attributes their own schema knows about (href,
  // target, rel, ...) — the very next time the writer re-saves the post
  // through the editor, Tiptap re-serializes the document from its internal
  // model and silently drops any attribute it doesn't recognize, including
  // data-il-rule. Relying on that attribute surviving a round-trip through
  // the editor caused this exact bug: one edit-and-save later, every
  // previously-approved link looked "unattributed", and the rule was
  // permanently blocked from suggesting anything else on that post.
  //
  // Instead: count real <a href> tags per normalized URL in the DOM (this
  // count IS reliable — the editor can restyle a link's attributes but
  // can't make it disappear), and separately count how many opportunities
  // WE have on record as "added" for that same URL (from the database,
  // which nothing but our own code writes to). If the DOM has more links to
  // a URL than we have approved records for, something we don't recognize
  // is linking there — block further suggestions until that's resolved.
  const domLinkCountByUrl = new Map<string, number>();
  $('#il-root a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const normalized = normalizeInternalUrl(href).normalized;
    domLinkCountByUrl.set(normalized, (domLinkCountByUrl.get(normalized) || 0) + 1);
  });

  // Existing per-rule opportunity count on this post, so maxLinksPerBlog is
  // respected across scans, not just within one scan pass. Also tracks how
  // many of OUR OWN "added" opportunities target each URL, for the DOM
  // comparison above — see the comment on domLinkCountByUrl.
  const existingCounts = new Map<string, number>();
  const addedCountByUrl = new Map<string, number>();
  const existingSlices = new Set<string>();
  const existing = await InternalLinkOpportunity.find({ postId: post._id, contentType }).select('ruleId targetUrl matchSlice status').lean();
  for (const o of existing) {
    existingSlices.add(`${o.ruleId}::${o.matchSlice}`);
    if (o.status !== 'rejected') {
      existingCounts.set(String(o.ruleId), (existingCounts.get(String(o.ruleId)) || 0) + 1);
    }
    if (o.status === 'added') {
      addedCountByUrl.set(o.targetUrl, (addedCountByUrl.get(o.targetUrl) || 0) + 1);
    }
  }

  const toCreate: Array<{ ruleId: any; anchorText: string; targetUrl: string; contextSnippet: string; matchSlice: string }> = [];

  const textNodes: Array<{ node: any; text: string }> = [];
  (function collect(el: any) {
    for (const child of $(el).contents().toArray()) {
      if (child.type === 'text') {
        textNodes.push({ node: child, text: child.data || '' });
      } else if (child.type === 'tag' && !EXCLUDED_TAGS.has(child.name)) {
        collect(child);
      }
      // tags in EXCLUDED_TAGS (and their descendants) are skipped entirely
    }
  })($('#il-root').get(0));

  for (const { text } of textNodes) {
    const claimed = new Array(text.length).fill(false);
    let allMatches: RawMatch[] = [];
    for (const rule of sortedRules) {
      const targetNorm = normalizeInternalUrl(rule.targetUrl);
      if (targetNorm.normalized === selfUrl) continue; // self-link protection, § 13
      const domCount = domLinkCountByUrl.get(targetNorm.normalized) || 0;
      const trackedAdded = addedCountByUrl.get(targetNorm.normalized) || 0;
      if (domCount > trackedAdded) continue; // § 17 — an untracked/organic link to this URL exists
      const already = existingCounts.get(String(rule._id)) || 0;
      if (already >= rule.maxLinksPerBlog) continue;
      const matches = findMatches(text, rule, claimed); // longest-anchor-first via sortedRules order + shared `claimed` mask prevents overlaps, § 15-16
      allMatches = allMatches.concat(matches);
    }
    for (const m of allMatches) {
      const already = existingCounts.get(String(m.rule._id)) || 0;
      if (already >= m.rule.maxLinksPerBlog) continue;

      const padStart = Math.max(0, m.start - CONTEXT_PAD);
      const padEnd = Math.min(text.length, m.end + CONTEXT_PAD);
      const matchSlice = text.slice(padStart, padEnd);
      const dedupeKey = `${m.rule._id}::${matchSlice}`;
      if (existingSlices.has(dedupeKey)) continue;
      existingSlices.add(dedupeKey);

      const before = text.slice(padStart, m.start);
      const anchor = text.slice(m.start, m.end);
      const after = text.slice(m.end, padEnd);
      const contextSnippet = buildContextSnippet(before, anchor, after);

      toCreate.push({
        ruleId: m.rule._id,
        anchorText: anchor,
        targetUrl: normalizeInternalUrl(m.rule.targetUrl).normalized,
        contextSnippet,
        matchSlice,
      });
      existingCounts.set(String(m.rule._id), already + 1);
    }
  }

  if (toCreate.length === 0) return { created: 0, skippedExisting: existing.length, byRule: {} };

  const perRule = new Map<string, number>();
  for (const c of toCreate) perRule.set(String(c.ruleId), (perRule.get(String(c.ruleId)) || 0) + 1);
  const byRule = Object.fromEntries(perRule);

  if (options.dryRun) return { created: toCreate.length, skippedExisting: existing.length, byRule };

  await InternalLinkOpportunity.insertMany(
    toCreate.map((c) => ({ postId: post._id, contentType, status: 'pending', history: [{ action: 'created', at: new Date() }], ...c }))
  );

  // Keep the rule's denormalized opportunity counter roughly in sync —
  // best-effort, not transactional; the admin list is a dashboard figure,
  // not a source of truth (Opportunity documents are).
  await Promise.all(
    [...perRule.entries()].map(([ruleId, count]) =>
      InternalLinkRule.updateOne({ _id: ruleId }, { $inc: { opportunitiesCount: count } })
    )
  );

  return { created: toCreate.length, skippedExisting: existing.length, byRule };
}