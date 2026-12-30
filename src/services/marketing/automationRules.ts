import crypto from 'crypto';
import { ProviderCapability } from '../../config/marketing';

/**
 * Automation: what a workflow may do, and the safeguards that stop it doing too
 * much (handover §11). All pure. The worker (automationService.ts) only executes
 * what this module has already approved.
 */
export interface Graph {
  trigger: { type: string; connectionId?: string | null; config: Record<string, any> };
  conditions: Array<{ type: string; config: Record<string, any> }>;
  actions: Array<{ type: string; config: Record<string, any> }>;
}

interface TriggerDef { label: string; providers: Array<'facebook' | 'instagram' | 'whatsapp' | 'any'>; needs: ProviderCapability | null; fields: string[] }
export const TRIGGERS: Record<string, TriggerDef> = {
  comment_contains_keyword: { label: 'A comment contains a keyword', providers: ['facebook', 'instagram'], needs: 'read_comments', fields: ['keywords'] },
  inbound_message_keyword:  { label: 'A message contains a keyword', providers: ['facebook', 'instagram', 'whatsapp'], needs: 'read_conversations', fields: ['keywords'] },
  new_conversation:         { label: 'A new conversation starts', providers: ['facebook', 'instagram', 'whatsapp'], needs: 'read_conversations', fields: [] },
  whatsapp_reply_received:  { label: 'A contact replies to a WhatsApp campaign', providers: ['whatsapp'], needs: 'read_conversations', fields: [] },
  post_failed:              { label: 'A post fails to publish', providers: ['any'], needs: null, fields: [] },
};

interface ActionDef { label: string; needs: ProviderCapability | null; needsTriggerProvider?: Array<'facebook' | 'instagram' | 'whatsapp'>; /** Only valid after one of these triggers (the action needs what that trigger produces). */ afterTriggers?: string[]; fields: string[]; externallyVisible: boolean }
export const ACTIONS: Record<string, ActionDef> = {
  reply_to_comment:       { label: 'Reply to the comment', needs: 'reply_to_comment', needsTriggerProvider: ['facebook', 'instagram'], afterTriggers: ['comment_contains_keyword'], fields: ['text'], externallyVisible: true },
  send_reply:             { label: 'Send a direct reply', needs: 'send_reply', needsTriggerProvider: ['facebook', 'instagram', 'whatsapp'], afterTriggers: ['inbound_message_keyword', 'new_conversation', 'whatsapp_reply_received'], fields: ['text'], externallyVisible: true },
  send_whatsapp_template: { label: 'Send an approved WhatsApp template', needs: 'send_template', afterTriggers: ['inbound_message_keyword', 'new_conversation', 'whatsapp_reply_received'], fields: ['templateId', 'connectionId'], externallyVisible: true },
  add_tag:                { label: 'Add a tag', needs: null, fields: ['tag'], externallyVisible: false },
  assign_conversation:    { label: 'Assign the conversation', needs: null, afterTriggers: ['inbound_message_keyword', 'new_conversation', 'whatsapp_reply_received'], fields: ['assigneeId'], externallyVisible: false },
  create_lead:            { label: 'Create or update a CRM lead', needs: null, afterTriggers: ['inbound_message_keyword', 'new_conversation', 'whatsapp_reply_received'], fields: [], externallyVisible: false },
  notify_team:            { label: 'Notify the team', needs: null, fields: ['message'], externallyVisible: false },
};
export const CONDITIONS: Record<string, { label: string; fields: string[] }> = {
  contact_has_tag:      { label: 'Contact has a tag', fields: ['tag'] },
  consent_opted_in:     { label: 'Contact has opted in to WhatsApp', fields: [] },
  text_matches:         { label: 'Text matches', fields: ['pattern'] },
  not_already_replied:  { label: 'We have not already replied', fields: [] },
};

export const MAX_ACTIONS = 10;
export const MAX_CONDITIONS = 10;

export interface ConnectionInfo { id: string; provider: string; status: string; capabilities: ProviderCapability[] }
export interface GraphProblem { path: string; message: string }

export function validateGraph(g: unknown, connections: ConnectionInfo[]): { ok: boolean; problems: GraphProblem[] } {
  const problems: GraphProblem[] = [];
  const bad = (path: string, message: string) => problems.push({ path, message });
  const graph = g as Graph | undefined;
  if (!graph || typeof graph !== 'object') return { ok: false, problems: [{ path: 'graph', message: 'A workflow needs a trigger and at least one action.' }] };

  const t = graph.trigger;
  const tdef = t && Object.prototype.hasOwnProperty.call(TRIGGERS, t.type) ? TRIGGERS[t.type] : undefined;
  let conn: ConnectionInfo | undefined;
  if (!tdef) bad('trigger.type', 'Choose a supported trigger.');
  else {
    if (tdef.providers[0] !== 'any') {
      conn = connections.find((c) => c.id === String(t.connectionId));
      if (!conn) bad('trigger.connectionId', 'Choose the connected account this workflow listens to.');
      else {
        if (!(tdef.providers as string[]).includes(conn.provider)) bad('trigger.connectionId', `${tdef.label} is not available for ${conn.provider}.`);
        if (conn.status !== 'connected') bad('trigger.connectionId', 'That account is not connected. Reconnect it first.');
        if (tdef.needs && !conn.capabilities.includes(tdef.needs)) bad('trigger.type', 'Not available through this platform connection.');
      }
    }
    for (const f of tdef.fields) {
      const v = t.config?.[f];
      if (f === 'keywords' && !(Array.isArray(v) && v.map((x: any) => String(x).trim()).filter(Boolean).length)) bad(`trigger.config.${f}`, 'Add at least one keyword.');
    }
  }

  if (!Array.isArray(graph.actions) || graph.actions.length === 0) bad('actions', 'Add at least one action.');
  else if (graph.actions.length > MAX_ACTIONS) bad('actions', `At most ${MAX_ACTIONS} actions.`);
  (Array.isArray(graph.actions) ? graph.actions : []).slice(0, MAX_ACTIONS).forEach((a, i) => {
    const p = `actions[${i}]`;
    const adef = a && Object.prototype.hasOwnProperty.call(ACTIONS, a.type) ? ACTIONS[a.type] : undefined;
    if (!adef) return bad(`${p}.type`, 'Choose a supported action.');
    if (adef.afterTriggers && tdef && !adef.afterTriggers.includes(t.type)) bad(`${p}.type`, `"${adef.label}" cannot follow the trigger "${tdef.label}".`);
    if (adef.needsTriggerProvider && conn && !adef.needsTriggerProvider.includes(conn.provider as any)) bad(`${p}.type`, `"${adef.label}" is not available for this trigger.`);
    if (adef.needsTriggerProvider && !conn && tdef && tdef.providers[0] === 'any') bad(`${p}.type`, `"${adef.label}" needs a trigger tied to a connected account.`);
    if (adef.needs && conn && !conn.capabilities.includes(adef.needs)) bad(`${p}.type`, 'Not available through this platform connection.');
    for (const f of adef.fields) {
      const v = a.config?.[f];
      if (v === undefined || v === null || String(v).trim() === '') bad(`${p}.config.${f}`, `${f} is required.`);
      if (f === 'text' && typeof v === 'string' && v.length > 1000) bad(`${p}.config.${f}`, 'Keep replies under 1000 characters.');
    }
  });
  if (Array.isArray(graph.conditions)) {
    if (graph.conditions.length > MAX_CONDITIONS) bad('conditions', `At most ${MAX_CONDITIONS} conditions.`);
    graph.conditions.slice(0, MAX_CONDITIONS).forEach((c, i) => {
      if (!c || !Object.prototype.hasOwnProperty.call(CONDITIONS, c.type)) bad(`conditions[${i}].type`, 'Choose a supported condition.');
      if (c?.type === 'text_matches') {
        const pat = String(c.config?.pattern ?? '');
        if (!pat) bad(`conditions[${i}].config.pattern`, 'pattern is required.');
        else if (pat.length > 200) bad(`conditions[${i}].config.pattern`, 'Pattern is too long.');
      }
    });
  }
  return { ok: problems.length === 0, problems };
}

// ── Runtime safeguards ──────────────────────────────────────────────────────
export interface RuntimeEvent {
  provider: string;
  providerAccountId: string;
  /** Who produced the event: the customer, or our own account / an automation. */
  authorId?: string | null;
  origin?: 'customer' | 'self' | 'automation';
  eventId: string;
  text?: string;
}

/**
 * Loop prevention (handover §11): an event that WE produced — an echo of our own
 * message, a comment our page wrote, anything an automation sent — never triggers
 * a workflow. Without this, "reply when someone says hi" answers its own reply forever.
 */
export function isSelfGeneratedEvent(e: RuntimeEvent): boolean {
  if (e.origin === 'self' || e.origin === 'automation') return true;
  return !!e.authorId && e.authorId === e.providerAccountId;
}

export interface SafeguardInput {
  globalPause: boolean;
  providerPaused: boolean;
  safeguards: { cooldownSeconds: number; maxPerContactPerDay: number; maxRunsPerHour: number };
  /** Runs of THIS workflow for THIS contact: when the last one was, and how many in the last 24 h. */
  lastRunForContactAt?: Date | null;
  runsForContactLast24h: number;
  runsLastHour: number;
}
export type SkipReason = 'global_pause' | 'provider_paused' | 'cooldown' | 'contact_daily_cap' | 'hourly_cap';

export function evaluateSafeguards(s: SafeguardInput, now: Date = new Date()): { allowed: true } | { allowed: false; reason: SkipReason } {
  if (s.globalPause) return { allowed: false, reason: 'global_pause' };
  if (s.providerPaused) return { allowed: false, reason: 'provider_paused' };
  if (s.lastRunForContactAt && now.getTime() - s.lastRunForContactAt.getTime() < s.safeguards.cooldownSeconds * 1000) return { allowed: false, reason: 'cooldown' };
  if (s.runsForContactLast24h >= s.safeguards.maxPerContactPerDay) return { allowed: false, reason: 'contact_daily_cap' };
  if (s.runsLastHour >= s.safeguards.maxRunsPerHour) return { allowed: false, reason: 'hourly_cap' };
  return { allowed: true };
}

// ── Matching ────────────────────────────────────────────────────────────────
/** Whole-word, case-insensitive: "demo" matches "Demo please!" but not "demonstrate". */
export function matchesKeyword(text: string | undefined | null, keywords: string[]): boolean {
  const t = String(text ?? '').toLowerCase();
  if (!t) return false;
  return keywords.some((k) => {
    const kw = String(k).trim().toLowerCase();
    if (!kw) return false;
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(t);
  });
}

/** `{{author_name}}` style placeholders from an allow-list; anything else is removed rather than echoed. */
const PLACEHOLDERS = ['author_name', 'first_name', 'account_name', 'post_title'];
export function renderTemplate(text: string, vars: Record<string, string | undefined>): string {
  return String(text).replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_m, key: string) => (PLACEHOLDERS.includes(key.toLowerCase()) ? String(vars[key.toLowerCase()] ?? '').slice(0, 100) : ''));
}

/** Same event + same workflow ⇒ same key ⇒ the unique index refuses a second run. */
export const triggerEventKey = (provider: string, eventId: string): string =>
  crypto.createHash('sha256').update(`${provider}:${eventId}`).digest('hex').slice(0, 40);
