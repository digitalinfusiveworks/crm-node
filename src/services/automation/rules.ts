/**
 * Pure rules for CRM Automation & Engagement — no database, no network, so every decision here is unit-tested.
 * (tests/unit/automationRules.test.ts)
 */
import crypto from 'crypto';

// ── Triggers ────────────────────────────────────────────────────────────────
export type RecordType = 'lead' | 'deal';
export interface TriggerDef { type: string; label: string; area: 'Leads' | 'Forms & bookings' | 'Follow-ups' | 'Deals'; record: RecordType | 'either'; kind: 'event' | 'time'; description: string }

export const TRIGGERS: TriggerDef[] = [
  { type: 'lead_created', label: 'Lead Created', area: 'Leads', record: 'lead', kind: 'event', description: 'A new lead is added (manually, by a form, popup or appointment booking; not by bulk import).' },
  { type: 'lead_assigned', label: 'Lead Assigned', area: 'Leads', record: 'lead', kind: 'event', description: 'A lead is assigned to an executive.' },
  { type: 'lead_status_changed', label: 'Lead Status Changed', area: 'Leads', record: 'lead', kind: 'event', description: 'A lead moves to a status (optionally a specific one).' },
  { type: 'lead_source', label: 'Lead Source', area: 'Leads', record: 'lead', kind: 'event', description: 'A new lead arrives from one of the selected sources.' },
  { type: 'form_submitted', label: 'Website Form Submitted', area: 'Forms & bookings', record: 'lead', kind: 'event', description: 'A website form submission becomes a lead. Pick one specific form, or leave it empty for every form.' },
  { type: 'appointment_booked', label: 'Appointment Booked', area: 'Forms & bookings', record: 'lead', kind: 'event', description: 'An appointment form booking becomes a lead. Pick one specific appointment form, or leave it empty for all.' },
  { type: 'popup_submitted', label: 'Popup Form Submitted', area: 'Forms & bookings', record: 'lead', kind: 'event', description: 'A popup form captures a lead. Pick one specific popup, or leave it empty for all popups.' },
  { type: 'no_contact_activity', label: 'No Contact Activity', area: 'Leads', record: 'lead', kind: 'time', description: 'No contact has been logged on the lead for a number of hours.' },
  { type: 'no_response', label: 'No Response', area: 'Leads', record: 'lead', kind: 'time', description: 'A message was sent and the lead has not replied within a number of hours.' },
  { type: 'lead_inactive', label: 'Lead Inactive', area: 'Leads', record: 'lead', kind: 'time', description: 'The lead has had no activity for a number of days.' },
  { type: 'followup_due', label: 'Follow-up Due', area: 'Follow-ups', record: 'either', kind: 'time', description: 'A lead or deal follow-up is due within the next few minutes.' },
  { type: 'followup_overdue', label: 'Follow-up Overdue', area: 'Follow-ups', record: 'either', kind: 'time', description: 'A follow-up was not completed on time.' },
  { type: 'deal_created', label: 'Deal Created', area: 'Deals', record: 'deal', kind: 'event', description: 'A new deal is created.' },
  { type: 'deal_stage_changed', label: 'Deal Stage Changed', area: 'Deals', record: 'deal', kind: 'event', description: 'A deal moves to a stage (optionally a specific one).' },
  { type: 'proposal_sent', label: 'Proposal Sent', area: 'Deals', record: 'deal', kind: 'event', description: 'A deal moves into the Proposal stage.' },
  { type: 'deal_won', label: 'Deal Won', area: 'Deals', record: 'deal', kind: 'event', description: 'A deal is marked Won.' },
  { type: 'deal_lost', label: 'Deal Lost', area: 'Deals', record: 'deal', kind: 'event', description: 'A deal is marked Lost.' },
];
export const TRIGGER_BY_TYPE: Record<string, TriggerDef> = Object.fromEntries(TRIGGERS.map((t) => [t.type, t]));
export const DEAL_STAGES = ['lead', 'qual', 'prop', 'neg', 'won', 'lost'] as const;

// ── Personalisation variables ───────────────────────────────────────────────
export interface VariableDef { key: string; label: string; example: string; /** used when the CRM has no value */ fallback?: string; record: 'both' | 'lead' | 'deal' }
export const VARIABLES: VariableDef[] = [
  { key: 'first_name', label: 'First name', example: 'Priya', fallback: 'there', record: 'both' },
  { key: 'last_name', label: 'Last name', example: 'Sharma', record: 'both' },
  { key: 'full_name', label: 'Full name', example: 'Priya Sharma', fallback: 'there', record: 'both' },
  { key: 'email', label: 'Email', example: 'priya@example.com', record: 'both' },
  { key: 'phone', label: 'Phone', example: '+91 98765 43210', record: 'both' },
  { key: 'company_name', label: 'Company', example: 'Acme Pvt Ltd', fallback: 'your company', record: 'both' },
  { key: 'lead_source', label: 'Lead source', example: 'Contact Form', record: 'lead' },
  { key: 'lead_status', label: 'Lead status', example: 'Qualified', record: 'lead' },
  { key: 'lead_owner', label: 'Lead owner', example: 'Aakarshan Kumar', record: 'both' },
  { key: 'assigned_user', label: 'Assigned user', example: 'Aakarshan Kumar', record: 'both' },
  { key: 'deal_name', label: 'Deal name', example: 'Website redesign', record: 'deal' },
  { key: 'deal_value', label: 'Deal value', example: '₹1,20,000', record: 'deal' },
  { key: 'deal_stage', label: 'Deal stage', example: 'Proposal', record: 'deal' },
  { key: 'follow_up_date', label: 'Follow-up date', example: '18 Dec 2026, 11:00 AM', record: 'both' },
];
export const VARIABLE_KEYS = new Set(VARIABLES.map((v) => v.key));
export const SAMPLE_VARS: Record<string, string> = Object.fromEntries(VARIABLES.map((v) => [v.key, v.example]));

const TOKEN_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*(?:\|\s*([^{}]*?))?\s*\}\}/g;

/** Every `{{token}}` in a text: its key and optional inline fallback (`{{first_name|there}}`). */
export function extractTokens(text: string): Array<{ key: string; fallback: string | null }> {
  const out: Array<{ key: string; fallback: string | null }> = [];
  for (const m of String(text ?? '').matchAll(TOKEN_RE)) out.push({ key: m[1], fallback: m[2] !== undefined ? m[2] : null });
  return out;
}
export const unknownTokens = (text: string): string[] => [...new Set(extractTokens(text).map((t) => t.key).filter((k) => !VARIABLE_KEYS.has(k)))];

export interface RenderResult { text: string; missing: string[] }
/**
 * Fill {{tokens}}. A token with no value uses its inline fallback, then the built-in fallback; if there is none, it is
 * reported in `missing` and the caller must NOT send (an unresolved token must never reach a customer).
 */
export function renderVariables(text: string, values: Record<string, string | undefined | null>, escape: (s: string) => string = (s) => s): RenderResult {
  const missing = new Set<string>();
  const out = String(text ?? '').replace(TOKEN_RE, (_m, key: string, inline: string | undefined) => {
    const v = values[key];
    if (v !== undefined && v !== null && String(v).trim() !== '') return escape(String(v));
    if (inline !== undefined && inline.trim() !== '') return escape(inline.trim());
    const def = VARIABLES.find((x) => x.key === key)?.fallback;
    if (def) return escape(def);
    missing.add(key);
    return '';
  });
  return { text: out, missing: [...missing] };
}
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

// ── Steps ───────────────────────────────────────────────────────────────────
export const STEP_TYPES = ['email', 'whatsapp', 'wait', 'wait_until', 'condition', 'assign_owner', 'notify_user', 'update_status', 'add_tag', 'remove_tag', 'create_followup', 'add_note', 'notify_owner', 'notify_manager', 'end'] as const;
export type StepType = typeof STEP_TYPES[number];
export interface StepMeta { type: StepType; label: string; group: 'Communication' | 'Timing & logic' | 'CRM' | 'Control'; description: string }
export const STEP_META: StepMeta[] = [
  { type: 'email', label: 'Send email', group: 'Communication', description: 'Send an email template to the lead or deal contact.' },
  { type: 'whatsapp', label: 'Send WhatsApp template', group: 'Communication', description: 'Send an approved WhatsApp template (needs recorded opt-in).' },
  { type: 'wait', label: 'Wait / delay', group: 'Timing & logic', description: 'Pause this execution for a set time. Survives restarts.' },
  { type: 'wait_until', label: 'Wait until a time of day', group: 'Timing & logic', description: 'Pause until the next time the clock shows the chosen time (IST) — e.g. send at 10:00 am, never at night.' },
  { type: 'condition', label: 'If / else condition', group: 'Timing & logic', description: 'Check something on the record and continue, jump or end.' },
  { type: 'assign_owner', label: 'Assign to a person', group: 'CRM', description: 'Assign the lead (or deal owner) to a specific team member and notify them.' },
  { type: 'notify_user', label: 'Notify a person', group: 'CRM', description: 'Send an in-app notification to a specific team member.' },
  { type: 'update_status', label: 'Update lead status', group: 'CRM', description: 'Move the lead to another status.' },
  { type: 'add_tag', label: 'Add tag', group: 'CRM', description: 'Add a tag to the lead.' },
  { type: 'remove_tag', label: 'Remove tag', group: 'CRM', description: 'Remove a tag from the lead.' },
  { type: 'create_followup', label: 'Create follow-up', group: 'CRM', description: 'Set the record\'s follow-up date so the sales owner is reminded.' },
  { type: 'add_note', label: 'Add CRM note', group: 'CRM', description: 'Add a note to the record\'s activity history.' },
  { type: 'notify_owner', label: 'Notify owner', group: 'CRM', description: 'Send an in-app notification to the assigned sales executive.' },
  { type: 'notify_manager', label: 'Notify manager', group: 'CRM', description: 'Send an in-app notification to the workspace admins.' },
  { type: 'end', label: 'End workflow', group: 'Control', description: 'Finish this execution.' },
];
export const MAX_STEPS = 40;
export const MAX_EXECUTION_STEPS = 80; // runtime guard
export const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;
export type TimeUnit = keyof typeof UNIT_MS;
export const MAX_WAIT_MS = 365 * UNIT_MS.days;

export const CONDITION_CHECKS = [
  { key: 'responded', label: 'Lead has responded since enrolment', record: 'both', needsValue: false },
  { key: 'contact_logged', label: 'Contact was logged by a person since enrolment', record: 'both', needsValue: false },
  { key: 'status_is', label: 'Lead status is…', record: 'lead', needsValue: true },
  { key: 'stage_is', label: 'Deal stage is…', record: 'deal', needsValue: true },
  { key: 'source_is', label: 'Lead source is…', record: 'lead', needsValue: true },
  { key: 'tag_has', label: 'Lead has tag…', record: 'lead', needsValue: true },
  { key: 'followup_completed', label: 'Follow-up is cleared / completed', record: 'both', needsValue: false },
  { key: 'origin_is', label: 'Lead came from this form / booking / popup…', record: 'lead', needsValue: true },
  { key: 'has_email', label: 'Contact has an email address', record: 'both', needsValue: false },
  { key: 'has_phone', label: 'Contact has a phone / WhatsApp number', record: 'both', needsValue: false },
  { key: 'opted_out', label: 'Contact has opted out (email or WhatsApp)', record: 'both', needsValue: false },
] as const;
export type ConditionCheck = typeof CONDITION_CHECKS[number]['key'];
const CHECK_BY_KEY = Object.fromEntries(CONDITION_CHECKS.map((c) => [c.key, c]));

export type Branch = { action: 'continue' | 'end' | 'goto'; to?: string | null };
export interface Step { id: string; type: string; title?: string; config?: Record<string, any> }

export const stepDuration = (cfg: any): number | null => {
  const n = Number(cfg?.amount); const unit = cfg?.unit as TimeUnit;
  if (!Number.isFinite(n) || n <= 0 || !UNIT_MS[unit]) return null;
  return Math.round(n * UNIT_MS[unit]);
};

// ── Validation (runs before a workflow can be activated) ────────────────────
export interface ValidationIssue { stepId?: string | null; field?: string; message: string }
export interface TemplateInfo { id: string; channel: 'email' | 'whatsapp'; name: string; archived: boolean; subject?: string; body?: string; /** whatsapp */ waStatus?: string | null; waConnectionOk?: boolean; waVariableCount?: number; mappedCount?: number }
export interface ValidationEnv { templates: Map<string, TemplateInfo>; emailReady: boolean; allowedStatuses?: string[]; /** ids of team members that exist in this workspace (owner id included); when omitted the check is skipped */ memberIds?: Set<string> }
export interface WorkflowDraft { name?: string; trigger: { type: string; config?: Record<string, any>; filters?: Record<string, any> }; steps: Step[]; entry?: any; exit?: any }

export function validateWorkflow(w: WorkflowDraft, env: ValidationEnv): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (message: string, stepId?: string | null, field?: string) => issues.push({ message, stepId: stepId ?? null, field });
  const trig = TRIGGER_BY_TYPE[w.trigger?.type];
  if (!trig) { add('Choose a trigger.', null, 'trigger'); return issues; }
  const cfg = w.trigger.config ?? {};
  if (trig.type === 'lead_source' && !(Array.isArray(w.trigger.filters?.sources) && w.trigger.filters!.sources.length)) add('Pick at least one lead source for this trigger.', null, 'trigger.filters.sources');
  if (trig.type === 'lead_inactive' && !(Number(cfg.afterDays) >= 1 && Number(cfg.afterDays) <= 365)) add('Set how many days of inactivity (1–365).', null, 'trigger.config.afterDays');
  if ((trig.type === 'no_contact_activity' || trig.type === 'no_response') && !(Number(cfg.afterHours) >= 1 && Number(cfg.afterHours) <= 24 * 90)) add('Set how many hours to wait (1–2160).', null, 'trigger.config.afterHours');
  if (trig.type === 'followup_due' && cfg.leadMinutes !== undefined && !(Number(cfg.leadMinutes) >= 5 && Number(cfg.leadMinutes) <= 1440)) add('"Minutes before due" must be between 5 and 1440.', null, 'trigger.config.leadMinutes');
  if (trig.type === 'followup_overdue' && cfg.graceMinutes !== undefined && !(Number(cfg.graceMinutes) >= 5 && Number(cfg.graceMinutes) <= 10080)) add('"Minutes after due" must be between 5 and 10080.', null, 'trigger.config.graceMinutes');

  const steps = Array.isArray(w.steps) ? w.steps : [];
  if (!steps.length) { add('Add at least one step.'); return issues; }
  if (steps.length > MAX_STEPS) add(`A workflow can have at most ${MAX_STEPS} steps.`);
  const ids = new Set<string>();
  const index = new Map<string, number>();
  steps.forEach((s, i) => { if (!s.id || ids.has(s.id)) add('Every step needs its own id.', s.id); ids.add(s.id); index.set(s.id, i); });

  const recordIsLeadOnly = trig.record === 'lead';
  const recordIsDealOnly = trig.record === 'deal';

  steps.forEach((s, i) => {
    const c = s.config ?? {};
    const label = s.title || STEP_META.find((m) => m.type === s.type)?.label || s.type;
    if (!(STEP_TYPES as readonly string[]).includes(s.type)) { add(`"${label}" is not a supported step.`, s.id); return; }
    switch (s.type) {
      case 'email':
      case 'whatsapp': {
        const ch = s.type;
        const t = c.templateId ? env.templates.get(String(c.templateId)) : undefined;
        if (!c.templateId) { add(`"${label}": choose a ${ch === 'email' ? 'email' : 'WhatsApp'} template.`, s.id, 'templateId'); break; }
        if (!t || t.archived) { add(`"${label}": the chosen template no longer exists or is archived.`, s.id, 'templateId'); break; }
        if (t.channel !== ch) { add(`"${label}": the template is a ${t.channel} template.`, s.id, 'templateId'); break; }
        if (ch === 'email') {
          if (!env.emailReady) add(`"${label}": email sending is not available on this server.`, s.id);
          if (!(t.subject || '').trim()) add(`"${label}": the email template has no subject.`, s.id);
          if (!(t.body || '').trim()) add(`"${label}": the email template has no message.`, s.id);
          const bad = unknownTokens(`${t.subject} ${t.body}`);
          if (bad.length) add(`"${label}": unknown variable ${bad.map((b) => `{{${b}}}`).join(', ')}.`, s.id);
        } else {
          if (!t.waConnectionOk) add(`"${label}": connect a WhatsApp Business number first (Marketing → Integrations).`, s.id);
          if (t.waStatus !== 'APPROVED') add(`"${label}": the WhatsApp template is ${String(t.waStatus || 'not found').toLowerCase().replace('_', ' ')}; only approved templates can be sent.`, s.id);
          if ((t.waVariableCount ?? 0) > (t.mappedCount ?? 0)) add(`"${label}": fill every WhatsApp template variable.`, s.id);
        }
        break;
      }
      case 'wait': {
        const d = stepDuration(c);
        if (d === null) add(`"${label}": set a wait time greater than zero.`, s.id);
        else if (d > MAX_WAIT_MS) add(`"${label}": a wait can be at most 365 days.`, s.id);
        break;
      }
      case 'condition': {
        const chk = CHECK_BY_KEY[c.check as string];
        if (!chk) { add(`"${label}": choose what to check.`, s.id); break; }
        if (chk.needsValue && !String(c.value ?? '').trim()) add(`"${label}": enter a value to compare with.`, s.id);
        if (chk.record === 'lead' && recordIsDealOnly) add(`"${label}": this check is for leads but the trigger starts from a deal.`, s.id);
        if (chk.record === 'deal' && recordIsLeadOnly) add(`"${label}": this check is for deals but the trigger starts from a lead.`, s.id);
        for (const side of ['yes', 'no'] as const) {
          const b: Branch = c[side] ?? { action: 'continue' };
          if (!['continue', 'end', 'goto'].includes(b.action)) add(`"${label}": invalid ${side.toUpperCase()} branch.`, s.id);
          if (b.action === 'goto') {
            const to = b.to ? index.get(b.to) : undefined;
            if (to === undefined) add(`"${label}": the ${side.toUpperCase()} branch jumps to a step that does not exist.`, s.id);
            else if (to <= i) add(`"${label}": a branch can only jump forward.`, s.id);
          }
        }
        break;
      }
      case 'wait_until': {
        const h = Number(c.hour); const m = Number(c.minute ?? 0);
        if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(m) || m < 0 || m > 59) add(`"${label}": choose a time of day.`, s.id);
        break;
      }
      case 'assign_owner':
      case 'notify_user': {
        if (s.type === 'assign_owner' && recordIsDealOnly) add(`"${label}": assigning a person works for leads; the trigger starts from a deal.`, s.id);
        if (!c.memberId) add(`"${label}": choose a person.`, s.id);
        else if (env.memberIds && !env.memberIds.has(String(c.memberId))) add(`"${label}": the chosen person is no longer in this workspace.`, s.id);
        if (s.type === 'notify_user') {
          const txt = String(c.message ?? '').trim();
          if (!txt) add(`"${label}": write the message.`, s.id);
          else { const bad = unknownTokens(txt); if (bad.length) add(`"${label}": unknown variable ${bad.map((b) => `{{${b}}}`).join(', ')}.`, s.id); }
        }
        break;
      }
      case 'update_status':
        if (recordIsDealOnly) add(`"${label}": lead status can only change when the trigger starts from a lead.`, s.id);
        if (!c.status) add(`"${label}": choose a status.`, s.id);
        else if (env.allowedStatuses && !env.allowedStatuses.includes(c.status)) add(`"${label}": "${c.status}" is not a lead status.`, s.id);
        break;
      case 'add_tag':
      case 'remove_tag':
        if (recordIsDealOnly) add(`"${label}": tags are on leads; the trigger starts from a deal.`, s.id);
        if (!String(c.tag ?? '').trim()) add(`"${label}": enter a tag.`, s.id);
        else if (String(c.tag).length > 40) add(`"${label}": a tag can be at most 40 characters.`, s.id);
        break;
      case 'create_followup': {
        const d = stepDuration({ amount: c.amount, unit: c.unit });
        if (d === null) add(`"${label}": set when the follow-up is due.`, s.id);
        break;
      }
      case 'add_note':
      case 'notify_owner':
      case 'notify_manager': {
        const txt = String(c.text ?? c.message ?? '').trim();
        if (!txt) add(`"${label}": write the ${s.type === 'add_note' ? 'note' : 'message'}.`, s.id);
        else {
          const bad = unknownTokens(txt);
          if (bad.length) add(`"${label}": unknown variable ${bad.map((b) => `{{${b}}}`).join(', ')}.`, s.id);
        }
        break;
      }
      default: break;
    }
  });
  return issues;
}

/** Stable fingerprint of what activation would freeze — used to tell "published" from "has unpublished changes". */
export function fingerprint(def: { trigger: any; steps: any; entry: any; exit: any }): string {
  const norm = (v: any): any => Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.keys(v).sort().reduce((a: any, k) => { a[k] = norm(v[k]); return a; }, {}) : v;
  // JSON round-trip first: Mongoose documents/subdocuments have circular internals, toJSON() gives plain data.
  const plain = JSON.parse(JSON.stringify({ t: def.trigger, s: def.steps, e: def.entry, x: def.exit }));
  return crypto.createHash('sha256').update(JSON.stringify(norm(plain))).digest('hex').slice(0, 32);
}

// ── Entry / filters / re-entry ──────────────────────────────────────────────
export interface FilterFacts { originId?: string | null; originKind?: string | null; source?: string | null; status?: string | null; ownerIds?: string[]; tags?: string[]; stage?: string | null; value?: number | null; toStatus?: string | null; toStage?: string | null }
export interface TriggerFilters { originIds?: string[]; sources?: string[]; statuses?: string[]; ownerIds?: string[]; tags?: string[]; stages?: string[]; minValue?: number | null; maxValue?: number | null }
const has = (a: unknown): a is string[] => Array.isArray(a) && a.length > 0;

export function matchesFilters(f: TriggerFilters | undefined, facts: FilterFacts): { ok: boolean; reason?: string } {
  if (!f) return { ok: true };
  if (has(f.originIds) && !(facts.originId && f.originIds.includes(facts.originId))) return { ok: false, reason: 'origin' };
  if (has(f.sources) && !(facts.source && f.sources.includes(facts.source))) return { ok: false, reason: 'source' };
  if (has(f.statuses) && !(facts.status && f.statuses.includes(facts.status))) return { ok: false, reason: 'status' };
  if (has(f.stages) && !(facts.stage && f.stages.includes(facts.stage))) return { ok: false, reason: 'stage' };
  if (has(f.ownerIds) && !(facts.ownerIds ?? []).some((o) => f.ownerIds!.includes(o))) return { ok: false, reason: 'owner' };
  if (has(f.tags) && !(facts.tags ?? []).some((t) => f.tags!.map((x) => x.toLowerCase()).includes(String(t).toLowerCase()))) return { ok: false, reason: 'tag' };
  if (f.minValue != null && !(facts.value != null && facts.value >= f.minValue)) return { ok: false, reason: 'value' };
  if (f.maxValue != null && !(facts.value != null && facts.value <= f.maxValue)) return { ok: false, reason: 'value' };
  return { ok: true };
}

/** Does this trigger's own config (toStatus / toStage) match the event? */
export function matchesTriggerConfig(type: string, cfg: Record<string, any> | undefined, facts: FilterFacts): boolean {
  if (type === 'lead_status_changed' && cfg?.toStatus) return facts.toStatus === cfg.toStatus;
  if (type === 'deal_stage_changed' && cfg?.toStage) return facts.toStage === cfg.toStage;
  return true;
}

export interface ReentryInput { policy: 'never' | 'after_completion' | 'always'; cooldownDays: number; hasActive: boolean; lastFinishedAt?: Date | null; hasAny: boolean; now?: Date }
export function reentryDecision(i: ReentryInput): { allowed: true } | { allowed: false; reason: string } {
  if (i.hasActive) return { allowed: false, reason: 'already_in_workflow' };
  if (i.policy === 'always') return { allowed: true };
  if (i.policy === 'never') return i.hasAny ? { allowed: false, reason: 'already_ran' } : { allowed: true };
  const now = (i.now ?? new Date()).getTime();
  if (i.lastFinishedAt && now - i.lastFinishedAt.getTime() < Math.max(0, i.cooldownDays) * UNIT_MS.days) return { allowed: false, reason: 'cooldown' };
  return { allowed: true };
}

// ── Execution rules ─────────────────────────────────────────────────────────
export const EXIT_STATUSES_DEFAULT = ['Converted', 'Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead'];

export interface ExitFacts { triggerType: string; triggerToStatus?: string | null; recordType: RecordType; leadStatus?: string | null; dealStage?: string | null; responded: boolean; recordGone: boolean }
export function exitDecision(exit: { onResponse?: boolean; onDealClosed?: boolean; onStatuses?: string[] } | undefined, f: ExitFacts): string | null {
  if (f.recordGone) return 'record_removed';
  if (exit?.onResponse && f.responded) return 'responded';
  if (exit?.onDealClosed && f.recordType === 'deal' && ['won', 'lost'].includes(String(f.dealStage)) && !['deal_won', 'deal_lost'].includes(f.triggerType)) return 'deal_closed';
  if (f.recordType === 'lead' && has(exit?.onStatuses) && f.leadStatus && exit!.onStatuses!.includes(f.leadStatus) && f.leadStatus !== f.triggerToStatus) return `status_${f.leadStatus}`;
  return null;
}

export interface ConditionFacts { originId?: string | null; hasEmail?: boolean; hasPhone?: boolean; responded: boolean; contactLogged: boolean; leadStatus?: string | null; dealStage?: string | null; source?: string | null; tags?: string[]; followUpDate?: Date | null; optedOut: boolean }
export function evaluateCheck(check: string, value: string | undefined, f: ConditionFacts): boolean {
  switch (check) {
    case 'responded': return f.responded;
    case 'contact_logged': return f.contactLogged;
    case 'status_is': return !!f.leadStatus && f.leadStatus === value;
    case 'stage_is': return !!f.dealStage && f.dealStage === value;
    case 'source_is': return !!f.source && f.source === value;
    case 'tag_has': return (f.tags ?? []).some((t) => String(t).toLowerCase() === String(value ?? '').toLowerCase());
    case 'followup_completed': return !f.followUpDate;
    case 'origin_is': return !!f.originId && f.originId === value;
    case 'has_email': return !!f.hasEmail;
    case 'has_phone': return !!f.hasPhone;
    case 'opted_out': return f.optedOut;
    default: return false;
  }
}

/** Milliseconds from `now` until the next clock time `hour:minute` in IST (UTC+5:30, no daylight saving). Never 0: if it is exactly that time, wait a full day. */
export function msUntilIstTime(hour: number, minute: number, now: Date = new Date()): number {
  const IST = 330 * 60_000;
  const local = new Date(now.getTime() + IST);
  const target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute, 0, 0);
  let diff = target - local.getTime();
  if (diff <= 0) diff += UNIT_MS.days;
  return diff;
}

/** Where to go after a step: the next step id, or null = finished. */
export function nextStepId(steps: Step[], currentId: string, branch?: Branch): string | null {
  const i = steps.findIndex((s) => s.id === currentId);
  if (branch?.action === 'end') return null;
  if (branch?.action === 'goto' && branch.to && steps.some((s) => s.id === branch.to)) return branch.to;
  return steps[i + 1]?.id ?? null;
}

/** Backoff for transient failures: 1 min, 5 min, 15 min, then give up. */
export const RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000];
export const MAX_STEP_ATTEMPTS = RETRY_BACKOFF_MS.length + 1;

// ── Email unsubscribe token (signed, no database lookup needed to verify) ───
export function signUnsub(payload: { w: string; e: string; l?: string | null }, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32);
  return `${body}.${sig}`;
}
export function verifyUnsub(token: string, secret: string): { w: string; e: string; l?: string | null } | null {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', secret).update(body).digest('base64url').slice(0, 32);
  const a = Buffer.from(sig); const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return p?.w && p?.e ? p : null; } catch { return null; }
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
