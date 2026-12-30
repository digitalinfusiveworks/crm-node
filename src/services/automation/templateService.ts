import mongoose from 'mongoose';
import AutomationTemplate, { IAutomationTemplate } from '../../models/AutomationTemplate';
import AutomationWorkflow from '../../models/AutomationWorkflow';
import MarketingConnection from '../../models/MarketingConnection';
import MarketingWhatsAppTemplate from '../../models/MarketingWhatsAppTemplate';
import { Actor } from './workflowService';
import { loadRecord } from './context';
import { buildEmail, sanitizeEmailHtml } from './delivery';
import { bad, conflict, notFound } from './errors';
import { findBlockedWordInEmail } from '../emailContentFilter';
import { SAMPLE_VARS, VARIABLE_KEYS, renderVariables, unknownTokens } from './rules';
import { STARTER_BY_KEY, STARTER_TEMPLATES } from './starterTemplates';

const nameKey = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');
const str = (v: unknown, max: number): string => String(v ?? '').trim().slice(0, max);

export const publicTemplate = (t: any) => ({
  id: String(t._id), name: t.name, channel: t.channel, category: t.category, language: t.language, subject: t.subject ?? '', preheader: t.preheader ?? '', body: t.body ?? '', bodyFormat: t.bodyFormat,
  waTemplateId: t.waTemplateId ? String(t.waTemplateId) : null, variableMap: t.variableMap ?? [], starterKey: t.starterKey ?? null, archived: !!t.archived, usageCount: t.usageCount ?? 0, createdByName: t.createdByName ?? null, createdAt: t.createdAt, updatedAt: t.updatedAt,
});

function cleanMap(raw: any): IAutomationTemplate['variableMap'] {
  const list = Array.isArray(raw) ? raw.slice(0, 20) : [];
  return list.map((m: any) => {
    const source: 'field' | 'static' = m?.source === 'static' ? 'static' : 'field';
    const value = str(m?.value, 500);
    if (source === 'field' && value && !VARIABLE_KEYS.has(value)) bad(`"${value}" is not a CRM field you can use.`, { field: 'variableMap' });
    return { index: Number(m?.index), component: str(m?.component, 20) || 'BODY', source, value };
  }).filter((m) => Number.isInteger(m.index) && m.index >= 1);
}

async function loadWhatsApp(workspaceId: string, id: unknown) {
  if (!id || !mongoose.isValidObjectId(String(id))) bad('Choose a WhatsApp template from Marketing → WhatsApp.', { field: 'waTemplateId' });
  const t = await MarketingWhatsAppTemplate.findOne({ _id: id as any, workspaceId }).lean();
  if (!t) notFound('WhatsApp template');
  return t as any;
}

export async function createTemplate(a: Actor, raw: any): Promise<IAutomationTemplate> {
  const channel = raw?.channel === 'whatsapp' ? 'whatsapp' : raw?.channel === 'email' ? 'email' : bad('Choose email or WhatsApp.', { field: 'channel' });
  return save(a, null, channel as 'email' | 'whatsapp', raw);
}
export async function updateTemplate(a: Actor, id: string, raw: any): Promise<IAutomationTemplate> {
  const t = await load(a.workspaceId, id);
  return save(a, t, t.channel, raw);
}
async function load(workspaceId: string, id: string): Promise<IAutomationTemplate> {
  if (!mongoose.isValidObjectId(id)) return notFound('Template');
  return (await AutomationTemplate.findOne({ _id: id, workspaceId })) ?? notFound('Template');
}

async function save(a: Actor, existing: IAutomationTemplate | null, channel: 'email' | 'whatsapp', raw: any): Promise<IAutomationTemplate> {
  const name = str(raw?.name ?? existing?.name, 120);
  if (name.length < 2) bad('Give the template a name.', { field: 'name' });
  const dup = await AutomationTemplate.exists({ workspaceId: a.workspaceId, channel, nameKey: nameKey(name), archived: false, ...(existing ? { _id: { $ne: existing._id } } : {}) });
  if (dup) conflict('A template with this name already exists for this channel.', 'DUPLICATE_NAME');
  const doc: Partial<IAutomationTemplate> = { name, nameKey: nameKey(name), category: str(raw?.category ?? existing?.category ?? 'general', 60) || 'general' };
  if (channel === 'email') {
    const subject = str(raw?.subject ?? existing?.subject, 250); const format = (raw?.bodyFormat ?? existing?.bodyFormat) === 'html' ? 'html' : 'text';
    let body = String(raw?.body ?? existing?.body ?? '').slice(0, 100_000);
    if (!subject) bad('Add a subject line.', { field: 'subject' });
    if (!body.trim()) bad('Write the message.', { field: 'body' });
    const preheader = str(raw?.preheader ?? existing?.preheader, 200);
    const unknown = unknownTokens(`${subject} ${preheader} ${body}`);
    if (unknown.length) bad(`Unknown variable ${unknown.map((u) => `{{${u}}}`).join(', ')}. Use the variable list.`, { field: 'body' });
    if (format === 'html') body = sanitizeEmailHtml(body);
    const blocked = findBlockedWordInEmail({ subject: `${subject} ${preheader}`, ...(format === 'html' ? { html: body } : { text: body }) });
    if (blocked) bad(`The word "${blocked}" is not allowed in emails. Remove it to save the template.`, { field: 'body' });
    Object.assign(doc, { subject, preheader, body, bodyFormat: format, language: str(raw?.language ?? existing?.language ?? 'en', 20) || 'en' });
  } else {
    const wa = await loadWhatsApp(a.workspaceId, raw?.waTemplateId ?? existing?.waTemplateId);
    Object.assign(doc, { waTemplateId: wa._id, waConnectionId: wa.connectionId, language: wa.language, category: wa.category?.toLowerCase?.() || 'general', variableMap: cleanMap(raw?.variableMap ?? existing?.variableMap), subject: '', body: '' });
  }
  if (existing) { existing.set(doc); await existing.save(); return existing; }
  return AutomationTemplate.create({ ...doc, workspaceId: a.workspaceId, channel, createdBy: a.userId, createdByName: a.userName });
}

export async function archiveTemplate(a: Actor, id: string): Promise<{ template: IAutomationTemplate; usedBy: string[] }> {
  const t = await load(a.workspaceId, id);
  const used = await AutomationWorkflow.find({ workspaceId: a.workspaceId, status: { $in: ['active', 'paused'] }, 'steps.config.templateId': String(t._id) }).select('name').lean();
  if (used.length) conflict(`This template is used by active workflow${used.length > 1 ? 's' : ''}: ${used.map((u: any) => u.name).join(', ')}. Pause or edit them first.`, 'TEMPLATE_IN_USE');
  t.archived = true; await t.save();
  return { template: t, usedBy: [] };
}
export async function duplicateTemplate(a: Actor, id: string): Promise<IAutomationTemplate> {
  const t = await load(a.workspaceId, id);
  let n = `${t.name} (copy)`.slice(0, 120); let i = 2;
  while (await AutomationTemplate.exists({ workspaceId: a.workspaceId, channel: t.channel, nameKey: nameKey(n), archived: false })) n = `${t.name} (copy ${i++})`.slice(0, 120);
  return save(a, null, t.channel, { ...publicTemplate(t), name: n });
}

/** Preview with sample CRM data, or with a real record's data. Never sends anything. */
export async function previewTemplate(workspaceId: string, id: string, rec?: { type: 'lead' | 'deal'; id: string }) {
  const t = await load(workspaceId, id);
  const r = rec ? await loadRecord(workspaceId, rec.type, rec.id) : null;
  const vars = r ? r.vars : SAMPLE_VARS;
  if (t.channel === 'email') {
    const b = await buildEmail(workspaceId, t, vars);
    return { channel: 'email', subject: b.subject, html: b.html, text: b.text, missing: b.missing, sample: !r };
  }
  const wa: any = t.waTemplateId ? await MarketingWhatsAppTemplate.findOne({ _id: t.waTemplateId, workspaceId }).lean() : null;
  const body = (wa?.components ?? []).find((c: any) => c.type === 'BODY')?.text ?? '';
  const values: Record<string, string> = {}; const missing: string[] = [];
  for (const m of t.variableMap) { const v = m.source === 'static' ? m.value : renderVariables(`{{${m.value}}}`, vars).text; if (!String(v).trim()) missing.push(`{{${m.index}}}`); values[String(m.index)] = v; }
  return { channel: 'whatsapp', text: String(body).replace(/\{\{(\d+)\}\}/g, (_x, n) => values[n] || `{{${n}}}`), status: wa?.status ?? 'NOT_FOUND', missing, sample: !r };
}

/** Approved / pending WhatsApp templates the workspace can point a template at (they are created and approved in Marketing). */
export async function listWhatsAppSources(workspaceId: string) {
  const [rows, conns] = await Promise.all([
    MarketingWhatsAppTemplate.find({ workspaceId }).sort({ name: 1 }).lean(),
    MarketingConnection.find({ workspaceId, provider: 'whatsapp', status: { $ne: 'disconnected' } }).select('displayName status').lean(),
  ]);
  const cn = new Map(conns.map((c: any) => [String(c._id), c]));
  return rows.map((t: any) => ({ id: String(t._id), name: t.name, language: t.language, category: t.category, status: t.status, variables: t.variables, body: (t.components ?? []).find((c: any) => c.type === 'BODY')?.text ?? '', connection: cn.get(String(t.connectionId))?.displayName ?? null, connectionStatus: cn.get(String(t.connectionId))?.status ?? 'disconnected' }));
}

// ── Starter library ─────────────────────────────────────────────────────────
/** The built-in email templates, each marked with whether this workspace already has its own copy. */
export async function listStarterTemplates(workspaceId: string) {
  const mine = await AutomationTemplate.find({ workspaceId, channel: 'email', archived: false, starterKey: { $ne: null } }).select('starterKey').lean();
  const have = new Map(mine.map((m: any) => [m.starterKey as string, String(m._id)]));
  return STARTER_TEMPLATES.map((s) => ({ key: s.key, name: s.name, group: s.group, subject: s.subject, preheader: s.preheader, body: s.body, installed: have.has(s.key), templateId: have.get(s.key) ?? null }));
}

/**
 * Make sure the workspace has its own copy of each starter template and return `key → template id`.
 * Idempotent: a copy already in the workspace (even one the person has edited or renamed) is reused, never duplicated
 * or overwritten. A same-named template the person wrote themselves is reused too, since names are unique per channel.
 * A copy that was archived is replaced with a fresh one.
 */
export async function installStarterTemplates(a: Actor, keys?: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set((keys?.length ? keys : STARTER_TEMPLATES.map((s) => s.key)))];
  const unknown = wanted.filter((k) => !STARTER_BY_KEY[k]);
  if (unknown.length) bad(`Unknown starter template: ${unknown.join(', ')}.`);
  const out = new Map<string, string>();
  for (const key of wanted) {
    const def = STARTER_BY_KEY[key];
    const existing: any = (await AutomationTemplate.findOne({ workspaceId: a.workspaceId, channel: 'email', archived: false, starterKey: key }).select('_id').lean())
      ?? (await AutomationTemplate.findOne({ workspaceId: a.workspaceId, channel: 'email', archived: false, nameKey: nameKey(def.name) }).select('_id').lean());
    if (existing) { out.set(key, String(existing._id)); continue; }
    try {
      const created = await save(a, null, 'email', { name: def.name, category: def.group.toLowerCase(), subject: def.subject, preheader: def.preheader, body: def.body, bodyFormat: 'text' });
      await AutomationTemplate.updateOne({ _id: created._id }, { $set: { starterKey: key } });
      out.set(key, String(created._id));
    } catch (e: any) {
      // Two requests installing at once: the other one won, use its copy.
      const again: any = await AutomationTemplate.findOne({ workspaceId: a.workspaceId, channel: 'email', archived: false, nameKey: nameKey(def.name) }).select('_id').lean();
      if (!again) throw e;
      out.set(key, String(again._id));
    }
  }
  return out;
}
