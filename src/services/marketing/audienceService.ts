import mongoose from 'mongoose';
import Lead from '../../models/Lead';
import MarketingConsent, { ConsentChannel, ConsentStatus, IMarketingConsent } from '../../models/MarketingConsent';
import MarketingContact, { IMarketingContact } from '../../models/MarketingContact';
import MarketingConversation from '../../models/MarketingConversation';
import MarketingMessage from '../../models/MarketingMessage';
import MarketingRecipient from '../../models/MarketingRecipient';
import MarketingImport from '../../models/MarketingImport';
import MarketingSegment, { IMarketingSegment } from '../../models/MarketingSegment';
import { LIMITS } from '../../config/marketing';
import { AuditCtx, recordAudit } from './auditService';
import { ConsentSource, consentChangeAllowed, maskPhone, phoneKeyFromInternational, phoneKeyFromParts } from './consentRules';
import { fail, notFound } from './errors';
import { ConsentKeySets, FilterDefinition, compileFilter, consentStatusesNeeded, describeFilter, validateFilter } from './segmentEngine';
import { cleanExternalText, escapeRegex, int, isObject, oneOf, str, strArr } from './validate';

/**
 * Contacts, consent and segments. The one rule everything here protects: consent is a RECORD
 * (who agreed, to what, where it came from), never an inference from the contact existing.
 */
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

// ── Contact identity ────────────────────────────────────────────────────────
export interface ContactInput { name?: string; email?: string; phone?: string; countryIso?: string; whatsapp?: string; source?: string; tags?: string[]; lifecycle?: string; customFields?: Record<string, any>; leadId?: string | null; leadScore?: number | null }

export function normalizeContactInput(i: ContactInput): { name: string; email: string | null; emailKey: string | null; phoneKey: string | null; countryIso: string | null; problems: string[] } {
  const problems: string[] = [];
  const name = cleanExternalText(i.name ?? '', 200).trim();
  const email = (i.email ?? '').trim().toLowerCase();
  let emailKey: string | null = null;
  if (email) { if (EMAIL_RE.test(email)) emailKey = email; else problems.push('Invalid email'); }
  // Prefer the WhatsApp number when one is given: it is the identity WhatsApp uses.
  const rawPhone = (i.whatsapp || i.phone || '').trim();
  let phoneKey: string | null = null;
  if (rawPhone) {
    phoneKey = rawPhone.startsWith('+') || rawPhone.startsWith('00') ? phoneKeyFromInternational(rawPhone) : (i.countryIso ? phoneKeyFromParts(i.countryIso, rawPhone.replace(/[\s-]/g, '')) : null);
    if (!phoneKey) problems.push(i.countryIso || rawPhone.startsWith('+') || rawPhone.startsWith('00') ? 'Invalid phone number' : 'Phone needs a country code (e.g. +91…) or a countryIso');
  }
  if (!name && !emailKey && !phoneKey) problems.push('Needs a name, email or phone');
  return { name: name || email || (phoneKey ? `+${phoneKey}` : 'Unknown'), email: emailKey, emailKey, phoneKey, countryIso: i.countryIso ? i.countryIso.toUpperCase().slice(0, 2) : null, problems };
}

export async function upsertContact(ctx: AuditCtx, input: ContactInput, opts: { sourceDefault?: string } = {}): Promise<{ contact: IMarketingContact; created: boolean }> {
  const n = normalizeContactInput(input);
  if (n.problems.length) return fail('VALIDATION_ERROR', n.problems.join('; '), { problems: n.problems });
  const or: any[] = [];
  if (n.phoneKey) or.push({ phoneKey: n.phoneKey });
  if (n.emailKey) or.push({ emailKey: n.emailKey });
  const existing = or.length ? await MarketingContact.findOne({ workspaceId: ctx.workspaceId, $or: or }) : null;
  const tags = [...new Set((input.tags ?? []).map((t) => String(t).trim().slice(0, 50)).filter(Boolean))].slice(0, 30);
  if (existing) {
    // Merge: fill gaps, never overwrite what a person already curated, never blank a field.
    if (!existing.email && n.email) { existing.email = n.email; existing.emailKey = n.emailKey; }
    if (!existing.phoneKey && n.phoneKey) existing.phoneKey = n.phoneKey;
    if (existing.name === existing.email || existing.name?.startsWith('+') || !existing.name) existing.name = n.name;
    existing.tags = [...new Set([...existing.tags, ...tags])].slice(0, 50);
    if (input.leadId && !existing.leadId) existing.leadId = oid(input.leadId);
    if (input.customFields) existing.customFields = { ...existing.customFields, ...input.customFields };
    existing.status = 'active';
    await existing.save();
    return { contact: existing, created: false };
  }
  const contact = await MarketingContact.create({
    workspaceId: ctx.workspaceId, name: n.name, email: n.email, emailKey: n.emailKey, phoneKey: n.phoneKey, countryIso: n.countryIso,
    source: (input.source || opts.sourceDefault || 'manual').slice(0, 60), lifecycle: (['subscriber', 'lead', 'customer', 'other'].includes(input.lifecycle ?? '') ? input.lifecycle : 'subscriber') as IMarketingContact['lifecycle'],
    tags, customFields: isObject(input.customFields) ? input.customFields : {}, leadId: input.leadId ? oid(input.leadId) : null, leadScore: typeof input.leadScore === 'number' ? input.leadScore : null,
    createdBy: ctx.actor?.id ?? null,
  });
  return { contact, created: true };
}

// ── Consent ─────────────────────────────────────────────────────────────────
export async function recordConsent(ctx: AuditCtx | null, workspaceId: string, p: { channel?: ConsentChannel; phoneKey: string; status: ConsentStatus; scope?: 'marketing' | 'utility' | 'all'; source: ConsentSource; evidenceRef?: string | null; policyVersion?: string; contactId?: string | null }): Promise<{ consent: IMarketingConsent; changed: boolean }> {
  const channel = p.channel ?? 'whatsapp';
  if (!/^[1-9]\d{7,14}$/.test(p.phoneKey)) return fail('VALIDATION_ERROR', 'That is not a valid phone number.', { field: 'phone' });
  const current = await MarketingConsent.findOne({ workspaceId, channel, phoneKey: p.phoneKey });
  const rule = consentChangeAllowed(current?.status ?? null, p.status, p.source, p.evidenceRef);
  if (!rule.allowed) return fail('CONSENT_REQUIRED', rule.reason, { phone: maskPhone(p.phoneKey) });
  const now = new Date();
  const scope = p.scope ?? current?.scope ?? 'marketing';
  const entry = { status: p.status, scope, source: p.source, at: now, byId: ctx?.actor ? oid(ctx.actor.id) : null, evidenceRef: p.evidenceRef ?? null };
  if (current && current.status === p.status && current.scope === scope) return { consent: current, changed: false };
  const doc = await MarketingConsent.findOneAndUpdate(
    { workspaceId, channel, phoneKey: p.phoneKey },
    {
      $set: { status: p.status, scope, source: p.source, evidenceRef: p.evidenceRef ?? null, policyVersion: p.policyVersion ?? current?.policyVersion ?? 'v1', ...(p.contactId ? { contactId: p.contactId } : {}), ...(p.status === 'opted_in' ? { capturedAt: now, withdrawnAt: null } : p.status === 'opted_out' ? { withdrawnAt: now } : {}) },
      $push: { history: entry }, $setOnInsert: { workspaceId, channel, phoneKey: p.phoneKey },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  if (ctx) await recordAudit(ctx, `consent.${p.status}`, 'consent', doc!._id, { phone: maskPhone(p.phoneKey), source: p.source, scope, evidence: p.evidenceRef ?? null });
  return { consent: doc as IMarketingConsent, changed: true };
}

export async function consentFor(workspaceId: string, phoneKeys: string[]): Promise<Map<string, IMarketingConsent>> {
  const out = new Map<string, IMarketingConsent>();
  for (let i = 0; i < phoneKeys.length; i += 5000) {
    const rows = await MarketingConsent.find({ workspaceId, channel: 'whatsapp', phoneKey: { $in: phoneKeys.slice(i, i + 5000) } });
    for (const r of rows) out.set(r.phoneKey, r);
  }
  return out;
}

export const publicContact = (c: IMarketingContact, consent?: IMarketingConsent | null) => ({
  id: String(c._id), name: c.name, email: c.email ?? null, phone: c.phoneKey ? `+${c.phoneKey}` : null, phoneMasked: c.phoneKey ? maskPhone(c.phoneKey) : null, source: c.source, lifecycle: c.lifecycle,
  tags: c.tags, customFields: c.customFields ?? {}, leadId: c.leadId ? String(c.leadId) : null, leadScore: c.leadScore ?? null, status: c.status, lastActivityAt: c.lastActivityAt ?? null, createdAt: c.createdAt,
  whatsappConsent: consent ? { status: consent.status, scope: consent.scope, source: consent.source, capturedAt: consent.capturedAt ?? null, withdrawnAt: consent.withdrawnAt ?? null, evidenceRef: consent.evidenceRef ?? null } : { status: 'unknown', scope: null, source: null, capturedAt: null, withdrawnAt: null, evidenceRef: null },
});

// ── Import (preview → confirm) ──────────────────────────────────────────────
export interface ImportRequest { rows: Array<Record<string, any>>; mapping: Record<string, string>; sourceTag?: string; defaultCountryIso?: string; consent?: { attestation?: string } | null; filename?: string; dryRun?: boolean }
const MAPPABLE = ['name', 'email', 'phone', 'countryIso', 'tags', 'lifecycle', 'leadScore'] as const;

export async function importContacts(ctx: AuditCtx, req: ImportRequest) {
  const rows = Array.isArray(req.rows) ? req.rows : [];
  if (!rows.length) return fail('VALIDATION_ERROR', 'The file has no rows.', { field: 'rows' });
  if (rows.length > LIMITS.IMPORT_MAX_ROWS) return fail('VALIDATION_ERROR', `Import at most ${LIMITS.IMPORT_MAX_ROWS} rows at a time.`, { field: 'rows' });
  const mapping: Record<string, string> = {};
  for (const k of MAPPABLE) if (typeof req.mapping?.[k] === 'string' && req.mapping[k]) mapping[k] = req.mapping[k].slice(0, 100);
  if (!mapping.name && !mapping.email && !mapping.phone) return fail('VALIDATION_ERROR', 'Map at least a name, email or phone column.', { field: 'mapping' });
  // Consent is NEVER inferred from an import. It is recorded only if the person attests, in words, that it already exists.
  const attestation = req.consent?.attestation?.trim() ?? '';
  if (req.consent && attestation.length < 10) return fail('CONSENT_REQUIRED', 'To record WhatsApp opt-in from this file, describe where and when these people agreed (at least 10 characters).', { field: 'consent.attestation' });

  const counts = { rows: rows.length, valid: 0, duplicate: 0, invalid: 0, created: 0, updated: 0, consentRecorded: 0 };
  const errors: Array<{ row: number; code: string; message: string }> = [];
  const seen = new Set<string>();
  const clean: Array<{ rowNo: number; input: ContactInput }> = [];
  rows.forEach((r, idx) => {
    const rowNo = idx + 2; // spreadsheet row (1 = header)
    const get = (k: string) => (mapping[k] ? r?.[mapping[k]] : undefined);
    const input: ContactInput = {
      name: String(get('name') ?? ''), email: String(get('email') ?? ''), phone: String(get('phone') ?? '').trim(), countryIso: String(get('countryIso') ?? req.defaultCountryIso ?? '').trim() || undefined,
      tags: String(get('tags') ?? '').split(/[,;|]/).map((t) => t.trim()).filter(Boolean), lifecycle: String(get('lifecycle') ?? '').toLowerCase() || undefined,
      source: (req.sourceTag || 'import').slice(0, 60), leadScore: get('leadScore') !== undefined && get('leadScore') !== '' && Number.isFinite(Number(get('leadScore'))) ? Number(get('leadScore')) : null,
    };
    const n = normalizeContactInput(input);
    if (n.problems.length) { counts.invalid++; if (errors.length < 200) errors.push({ row: rowNo, code: 'INVALID_ROW', message: n.problems.join('; ') }); return; }
    const keys = [n.phoneKey && `p:${n.phoneKey}`, n.emailKey && `e:${n.emailKey}`].filter(Boolean) as string[];
    if (!keys.length) keys.push(`n:${n.name.toLowerCase()}`);
    if (keys.some((k) => seen.has(k))) { counts.duplicate++; if (errors.length < 200) errors.push({ row: rowNo, code: 'DUPLICATE_IN_FILE', message: 'Appears earlier in this file' }); return; }
    keys.forEach((k) => seen.add(k)); counts.valid++; clean.push({ rowNo, input });
  });

  // Duplicates against existing contacts, for the preview.
  const phoneKeys = clean.map((c) => normalizeContactInput(c.input).phoneKey).filter(Boolean) as string[];
  const emailKeys = clean.map((c) => normalizeContactInput(c.input).emailKey).filter(Boolean) as string[];
  const existing = await MarketingContact.find({ workspaceId: ctx.workspaceId, $or: [{ phoneKey: { $in: phoneKeys } }, { emailKey: { $in: emailKeys } }] }).select('phoneKey emailKey').lean();
  const existingKeys = new Set(existing.flatMap((e) => [e.phoneKey && `p:${e.phoneKey}`, e.emailKey && `e:${e.emailKey}`]).filter(Boolean) as string[]);
  const wouldUpdate = clean.filter((c) => { const n = normalizeContactInput(c.input); return (n.phoneKey && existingKeys.has(`p:${n.phoneKey}`)) || (n.emailKey && existingKeys.has(`e:${n.emailKey}`)); }).length;

  if (req.dryRun) return { dryRun: true, importId: null, counts: { ...counts, created: counts.valid - wouldUpdate, updated: wouldUpdate }, errors, willRecordConsent: !!req.consent, consentCount: req.consent ? clean.filter((c) => normalizeContactInput(c.input).phoneKey).length : 0 };

  const imp = await MarketingImport.create({ workspaceId: ctx.workspaceId, filename: (req.filename || 'import.csv').slice(0, 200), status: 'processing', sourceTag: (req.sourceTag || 'import').slice(0, 60), mapping, createdBy: ctx.actor!.id, counts });
  for (const c of clean) {
    try {
      const { contact, created } = await upsertContact(ctx, c.input);
      created ? counts.created++ : counts.updated++;
      if (req.consent && contact.phoneKey) {
        const r = await recordConsent(ctx, ctx.workspaceId, { phoneKey: contact.phoneKey, status: 'opted_in', scope: 'marketing', source: 'import', evidenceRef: `import:${imp._id}: ${attestation}`.slice(0, 300), contactId: String(contact._id) }).catch((e) => { if (errors.length < 200) errors.push({ row: c.rowNo, code: e.code ?? 'CONSENT_SKIPPED', message: e.message }); return null; });
        if (r?.changed) counts.consentRecorded++;
      }
    } catch (e: any) { counts.invalid++; if (errors.length < 200) errors.push({ row: c.rowNo, code: e.code ?? 'ERROR', message: String(e.message).slice(0, 200) }); }
  }
  imp.counts = counts as any; imp.rowErrors = errors as any; imp.status = 'completed'; imp.completedAt = new Date();
  await imp.save();
  await recordAudit(ctx, 'audience.imported', 'import', imp._id, { ...counts, consentAttestation: !!req.consent, source: imp.sourceTag });
  return { dryRun: false, importId: String(imp._id), counts, errors, willRecordConsent: !!req.consent, consentCount: counts.consentRecorded };
}

/** Pull CRM leads in as contacts. Linking only: a lead is not consent, so none is recorded. */
export async function syncFromLeads(ctx: AuditCtx, opts: { afterId?: string | null; limit?: number } = {}) {
  const limit = Math.min(opts.limit ?? 2000, LIMITS.IMPORT_MAX_ROWS);
  const q: Record<string, any> = { workspaceId: ctx.workspaceId, isDeleted: false, isSpam: false, mergedIntoLeadId: null };
  if (opts.afterId && mongoose.isValidObjectId(opts.afterId)) q._id = { $gt: opts.afterId };
  const leads = await Lead.find(q).sort({ _id: 1 }).limit(limit).select('name email phone countryIso whatsapp whatsappCountryIso source tags status').lean();
  let created = 0, updated = 0, skipped = 0;
  for (const l of leads as any[]) {
    try {
      const { created: c } = await upsertContact(ctx, { name: l.name, email: l.email, phone: l.whatsapp || l.phone, countryIso: l.whatsapp ? l.whatsappCountryIso : l.countryIso, source: `crm:${l.source || 'lead'}`.slice(0, 60), tags: l.tags, lifecycle: 'lead', leadId: String(l._id) });
      c ? created++ : updated++;
    } catch { skipped++; }
  }
  await recordAudit(ctx, 'audience.synced_from_crm', 'contact', null, { created, updated, skipped });
  return { processed: leads.length, created, updated, skipped, nextAfterId: leads.length === limit ? String((leads[leads.length - 1] as any)._id) : null };
}

// ── Segments ────────────────────────────────────────────────────────────────
const nameKey = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');

async function consentSets(workspaceId: string, need: Array<'opted_in' | 'opted_out' | 'unknown'>): Promise<ConsentKeySets> {
  const out: ConsentKeySets = {};
  for (const s of need) {
    if (s === 'unknown') continue;
    out[s] = (await MarketingConsent.find({ workspaceId, channel: 'whatsapp', status: s }).limit(100_000).select('phoneKey').lean()).map((r) => r.phoneKey);
  }
  return out;
}

export async function segmentQuery(workspaceId: string, seg: Pick<IMarketingSegment, 'type' | 'filter' | 'contactIds'>): Promise<Record<string, any>> {
  if (seg.type === 'static') return { workspaceId, status: 'active', _id: { $in: seg.contactIds } };
  const v = validateFilter(seg.filter);
  if (!v.ok) return fail('VALIDATION_ERROR', v.problems[0].message, { problems: v.problems });
  return { workspaceId, status: 'active', ...compileFilter(v.filter, await consentSets(workspaceId, consentStatusesNeeded(v.filter))) };
}

/** Counting runs against live data; a pathological segment must not tie up the database, so it is time-boxed. */
const COUNT_MS = 10_000;
const boundedCount = (query: Record<string, any>) => MarketingContact.countDocuments(query).maxTimeMS(COUNT_MS);

export async function previewSegment(workspaceId: string, def: { type: 'static' | 'dynamic'; filter?: any; contactIds?: string[] }, limit = 8) {
  const query = await segmentQuery(workspaceId, { type: def.type, filter: def.filter, contactIds: (def.contactIds ?? []).map(oid) } as any);
  const [count, sample] = await Promise.all([boundedCount(query), MarketingContact.find(query).sort({ createdAt: -1 }).limit(limit)]);
  const phones = sample.map((s) => s.phoneKey).filter(Boolean) as string[];
  const consent = await consentFor(workspaceId, phones);
  const eligibleQuery = { ...query, phoneKey: { $type: 'string' } } as any;
  const withPhone = await boundedCount(eligibleQuery);
  return { count, withPhone, sample: sample.map((c) => publicContact(c, c.phoneKey ? consent.get(c.phoneKey) : null)), description: def.type === 'dynamic' && def.filter && validateFilter(def.filter).ok ? describeFilter((validateFilter(def.filter) as any).filter) : 'Selected contacts' };
}

export async function resolveSegmentContacts(workspaceId: string, seg: IMarketingSegment): Promise<IMarketingContact[]> {
  return MarketingContact.find(await segmentQuery(workspaceId, seg)).limit(50_000);
}

export async function saveSegment(ctx: AuditCtx, id: string | null, raw: any): Promise<IMarketingSegment> {
  if (!isObject(raw)) return fail('VALIDATION_ERROR', 'Send the segment details.');
  const existing = id ? await MarketingSegment.findOne({ _id: id, workspaceId: ctx.workspaceId, isDeleted: false }) : null;
  if (id && !existing) return notFound('Segment');
  const type = oneOf(raw.type ?? existing?.type, ['static', 'dynamic'] as const, 'type', 'dynamic');
  const name = raw.name !== undefined ? str(raw.name, 'name', { max: 120 }) : existing?.name ?? str(raw.name, 'name');
  let filter: any = existing?.filter ?? null;
  let contactIds: mongoose.Types.ObjectId[] = existing?.contactIds ?? [];
  if (type === 'dynamic') {
    if (raw.filter !== undefined || !existing) { const v = validateFilter(raw.filter); if (!v.ok) return fail('VALIDATION_ERROR', v.problems[0].message, { problems: v.problems }); filter = v.filter; }
    contactIds = [];
  } else {
    if (raw.contactIds !== undefined || !existing) {
      const ids = strArr(raw.contactIds ?? [], 'contactIds', { max: LIMITS.SEGMENT_STATIC_MAX, itemMax: 24 });
      if (ids.some((x) => !mongoose.isValidObjectId(x))) return fail('VALIDATION_ERROR', 'contactIds contains an invalid id.', { field: 'contactIds' });
      const valid = await MarketingContact.find({ workspaceId: ctx.workspaceId, _id: { $in: ids } }).select('_id').lean(); // another workspace's contacts are silently dropped
      contactIds = valid.map((v) => v._id as mongoose.Types.ObjectId);
    }
    filter = null;
  }
  const doc = existing ?? new MarketingSegment({ workspaceId: ctx.workspaceId, ownerId: ctx.actor?.id });
  doc.name = name; doc.nameKey = nameKey(name); doc.type = type; doc.filter = filter; doc.contactIds = contactIds;
  if (raw.description !== undefined) doc.description = str(raw.description, 'description', { required: false, max: 500 });
  if (raw.refreshMode !== undefined) doc.refreshMode = oneOf(raw.refreshMode, ['manual', 'auto'] as const, 'refreshMode');
  doc.version = (doc.version ?? 0) + (existing ? 1 : 0) || 1;
  doc.cachedCount = await boundedCount(await segmentQuery(ctx.workspaceId, doc)); doc.countedAt = new Date();
  await doc.save();
  await recordAudit(ctx, existing ? 'segment.updated' : 'segment.created', 'segment', doc._id, { name: doc.name, type, count: doc.cachedCount });
  return doc;
}

export async function deleteSegment(ctx: AuditCtx, id: string): Promise<void> {
  const seg = await MarketingSegment.findOne({ _id: id, workspaceId: ctx.workspaceId, isDeleted: false });
  if (!seg) return notFound('Segment');
  const WA = (await import('../../models/MarketingWhatsAppCampaign')).default;
  const inUse = await WA.countDocuments({ workspaceId: ctx.workspaceId, segmentId: seg._id, isDeleted: false, status: { $in: ['validated', 'scheduled', 'sending', 'paused'] } });
  if (inUse) return fail('INVALID_STATE', `This segment is used by ${inUse} active WhatsApp campaign(s).`, { campaigns: inUse });
  seg.isDeleted = true; await seg.save();
  await recordAudit(ctx, 'segment.deleted', 'segment', seg._id, { name: seg.name });
}

export const publicSegment = (s: IMarketingSegment) => ({
  id: String(s._id), name: s.name, description: s.description ?? '', type: s.type, filter: s.filter ?? null, ...(s.type === 'static' ? { contactIds: s.contactIds.map(String) } : {}), refreshMode: s.refreshMode, count: s.cachedCount, countedAt: s.countedAt ?? null,
  criteria: s.type === 'dynamic' && s.filter && validateFilter(s.filter).ok ? describeFilter((validateFilter(s.filter) as any).filter) : `${s.contactIds.length} selected contacts`, updatedAt: s.updatedAt, version: s.version,
});

export async function audienceStats(workspaceId: string) {
  const [contacts, optedIn, optedOut, dynamicSegments] = await Promise.all([
    MarketingContact.countDocuments({ workspaceId, status: 'active' }),
    MarketingConsent.countDocuments({ workspaceId, channel: 'whatsapp', status: 'opted_in', scope: { $in: ['marketing', 'all'] } }),
    MarketingConsent.countDocuments({ workspaceId, channel: 'whatsapp', status: 'opted_out' }),
    MarketingSegment.countDocuments({ workspaceId, isDeleted: false, type: 'dynamic' }),
  ]);
  return { contacts, whatsappEligible: optedIn, suppressed: optedOut, dynamicSegments };
}

export async function exportContactsCsv(ctx: AuditCtx, filter: Record<string, any> = {}): Promise<{ rows: any[][]; header: string[] }> {
  const rows = await MarketingContact.find({ workspaceId: ctx.workspaceId, status: 'active', ...filter }).sort({ createdAt: -1 }).limit(50_000);
  const consent = await consentFor(ctx.workspaceId, rows.map((r) => r.phoneKey).filter(Boolean) as string[]);
  await recordAudit(ctx, 'audience.exported', 'contact', null, { rows: rows.length });
  return { header: ['name', 'email', 'phone', 'source', 'lifecycle', 'tags', 'whatsapp_consent', 'consent_source', 'consent_captured_at', 'created_at'], rows: rows.map((c) => { const k = c.phoneKey ? consent.get(c.phoneKey) : null; return [c.name, c.email ?? '', c.phoneKey ? `+${c.phoneKey}` : '', c.source, c.lifecycle, c.tags.join(';'), k?.status ?? 'unknown', k?.source ?? '', k?.capturedAt?.toISOString() ?? '', c.createdAt.toISOString()]; }) };
}

export { escapeRegex, int };


// ── Segment refresh ─────────────────────────────────────────────────────────
/** Recount one segment now (manual refresh). Time-boxed; the previous count is kept if the query is too slow. */
export async function refreshSegment(ctx: AuditCtx, id: string): Promise<IMarketingSegment> {
  const seg = await MarketingSegment.findOne({ _id: id, workspaceId: ctx.workspaceId, isDeleted: false });
  if (!seg) return notFound('Segment');
  seg.cachedCount = await boundedCount(await segmentQuery(ctx.workspaceId, seg)); seg.countedAt = new Date();
  await seg.save();
  return seg;
}

/** "Auto" segments are recounted when their number is older than `maxAgeMs`; at most `max` per call so a list view stays cheap. */
export async function refreshStaleSegments(workspaceId: string, maxAgeMs = 15 * 60_000, max = 20): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const stale = await MarketingSegment.find({ workspaceId, isDeleted: false, refreshMode: 'auto', $or: [{ countedAt: null }, { countedAt: { $lt: cutoff } }] }).limit(max);
  let n = 0;
  for (const seg of stale) {
    try { seg.cachedCount = await boundedCount(await segmentQuery(workspaceId, seg)); seg.countedAt = new Date(); await seg.save(); n++; }
    catch { /* too slow or invalid right now: keep the previous count rather than fail the list */ }
  }
  return n;
}

// ── A person's data: export and erasure ─────────────────────────────────────
const loadContactForSubject = async (ctx: AuditCtx, id: string) => {
  const c = mongoose.isValidObjectId(id) ? await MarketingContact.findOne({ _id: id, workspaceId: ctx.workspaceId }) : null;
  return c ?? notFound('Contact');
};
const subjectConversationFilter = (ctx: AuditCtx, c: IMarketingContact) => ({ workspaceId: ctx.workspaceId, $or: [{ contactId: c._id }, ...(c.phoneKey ? [{ 'participant.phoneKey': c.phoneKey }] : [])] });

/** Everything held about one person, as JSON. Audited. Message bodies are included because they are the person's data. */
export async function exportSubjectData(ctx: AuditCtx, id: string) {
  const c = await loadContactForSubject(ctx, id);
  const [consent, convos, recipients] = await Promise.all([
    c.phoneKey ? MarketingConsent.find({ workspaceId: ctx.workspaceId, phoneKey: c.phoneKey }).lean() : [],
    MarketingConversation.find(subjectConversationFilter(ctx, c)).limit(200).lean(),
    MarketingRecipient.find({ workspaceId: ctx.workspaceId, $or: [{ contactId: c._id }, ...(c.phoneKey ? [{ phoneKey: c.phoneKey }] : [])] }).limit(1000).lean(),
  ]);
  const messages = convos.length ? await MarketingMessage.find({ workspaceId: ctx.workspaceId, conversationId: { $in: convos.map((x) => x._id) } }).sort({ createdAt: 1 }).limit(5000).lean() : [];
  await recordAudit(ctx, 'contact.data_exported', 'contact', c._id, { conversations: convos.length, messages: messages.length });
  return {
    exportedAt: new Date().toISOString(),
    contact: { id: String(c._id), name: c.name, email: c.email ?? null, phone: c.phoneKey ? `+${c.phoneKey}` : null, country: c.countryIso ?? null, source: c.source, lifecycle: c.lifecycle, tags: c.tags, customFields: c.customFields ?? {}, createdAt: c.createdAt, status: c.status },
    consent: consent.map((k: any) => ({ channel: k.channel, status: k.status, scope: k.scope, source: k.source, evidence: k.evidenceRef ?? null, capturedAt: k.capturedAt, withdrawnAt: k.withdrawnAt ?? null, history: (k.history ?? []).map((h: any) => ({ status: h.status, at: h.at, source: h.source })) })),
    conversations: convos.map((cv: any) => ({ provider: cv.provider, startedAt: cv.createdAt, notes: (cv.notes ?? []).map((n: any) => ({ text: n.text, at: n.at })), messages: messages.filter((m: any) => String(m.conversationId) === String(cv._id)).map((m: any) => ({ direction: m.direction, text: m.text, status: m.status, at: m.sentAt ?? m.receivedAt ?? m.createdAt })) })),
    campaignSends: recipients.map((r: any) => ({ campaignId: String(r.campaignId), status: r.status, sentAt: r.sentAt ?? null, deliveredAt: r.deliveredAt ?? null, readAt: r.readAt ?? null })),
    notes: 'CRM leads and deals are held in the CRM, not in Marketing; export those from the CRM.',
  };
}

/**
 * Erases a person from Marketing. The contact becomes an anonymous shell, their conversations/messages/notes are deleted,
 * and campaign-send rows lose the phone number. ONE exception, by design: if the person opted OUT, a suppression record
 * (the phone number and the opt-out, nothing else) is kept — deleting it would let someone who said STOP be messaged
 * again. That retention is stated in the response. The audit event carries ids and counts only, never personal data.
 */
export async function eraseContact(ctx: AuditCtx, id: string) {
  const c = await loadContactForSubject(ctx, id);
  const phoneKey = c.phoneKey;
  const consentRows = phoneKey ? await MarketingConsent.find({ workspaceId: ctx.workspaceId, phoneKey }) : [];
  const optedOut = consentRows.some((k) => k.status === 'opted_out');
  const convos = await MarketingConversation.find(subjectConversationFilter(ctx, c)).select('_id');
  const convoIds = convos.map((x) => x._id);
  const msgs = convoIds.length ? await MarketingMessage.deleteMany({ workspaceId: ctx.workspaceId, conversationId: { $in: convoIds } }) : { deletedCount: 0 };
  for (const cv of convos) {
    await MarketingConversation.updateOne({ _id: cv._id }, { $set: { 'participant.name': 'Erased contact', 'participant.handle': null, 'participant.avatarUrl': null, 'participant.phoneKey': null, 'participant.providerUserId': `erased:${cv._id}`, providerConversationId: `erased:${cv._id}`, contactId: null, leadId: null, labels: [], notes: [], lastMessagePreview: '', internalStatus: 'resolved', unreadCount: 0 } });
  }
  const recs = await MarketingRecipient.find({ workspaceId: ctx.workspaceId, $or: [{ contactId: c._id }, ...(phoneKey ? [{ phoneKey }] : [])] }).select('_id');
  for (const r of recs) await MarketingRecipient.updateOne({ _id: r._id }, { $set: { phoneKey: `erased:${r._id}`, variables: {}, consentSnapshot: null, errorMessageSafe: null } });
  if (phoneKey) {
    if (optedOut) await MarketingConsent.updateMany({ workspaceId: ctx.workspaceId, phoneKey }, { $set: { contactId: null, evidenceRef: null, history: [] } });
    else await MarketingConsent.deleteMany({ workspaceId: ctx.workspaceId, phoneKey });
  }
  await MarketingContact.updateOne({ _id: c._id }, { $set: { name: 'Erased contact', tags: [], customFields: {}, countryIso: null, leadId: null, clientId: null, status: 'archived', source: 'erased', erasedAt: new Date() }, $unset: { email: '', emailKey: '', phoneKey: '' } });
  await MarketingSegment.updateMany({ workspaceId: ctx.workspaceId, contactIds: c._id }, { $pull: { contactIds: c._id } });
  await recordAudit(ctx, 'contact.erased', 'contact', c._id, { conversations: convoIds.length, messages: msgs.deletedCount ?? 0, campaignRows: recs.length, suppressionRetained: optedOut });
  return {
    erased: true, conversations: convoIds.length, messages: msgs.deletedCount ?? 0, campaignRows: recs.length,
    suppressionRetained: optedOut,
    retentionNote: optedOut ? 'The phone number was kept ONLY as an opt-out record so this person is never messaged again.' : 'Nothing about this person was retained.',
    crmNote: 'CRM leads and deals are held in the CRM and are not changed by this action.',
  };
}
