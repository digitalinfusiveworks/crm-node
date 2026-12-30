import { Request } from 'express';
import MarketingAuditEvent from '../../models/MarketingAuditEvent';
import TeamMember from '../../models/TeamMember';
import User from '../../models/User';
import { Actor, actorOf } from './http';

/** Keys whose values must never reach the audit log (or any log). */
const SECRET_KEY = /token|secret|password|authorization|cipher|^code$|apikey|api_key|signature|verifier/i;

export function redactMeta(v: unknown, depth = 0): any {
  if (depth > 4) return '[truncated]';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redactMeta(x, depth + 1));
  if (v && typeof v === 'object' && !(v instanceof Date) && !('toHexString' in (v as any))) {
    const out: Record<string, any> = {};
    for (const [k, val] of Object.entries(v as Record<string, any>).slice(0, 40)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redactMeta(val, depth + 1);
    return out;
  }
  if (typeof v === 'string') return v.length > 300 ? `${v.slice(0, 300)}…` : v;
  return v;
}

const nameCache = new Map<string, { name: string; at: number }>();
async function actorName(a: Actor): Promise<string> {
  const k = `${a.model}:${a.id}`;
  const hit = nameCache.get(k);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.name;
  try {
    const doc: any = a.model === 'TeamMember' ? await TeamMember.findById(a.id).select('name').lean() : await User.findById(a.id).select('name').lean();
    const name = String(doc?.name ?? '');
    if (nameCache.size > 500) nameCache.clear();
    nameCache.set(k, { name, at: Date.now() });
    return name;
  } catch { return ''; }
}

export interface AuditCtx { workspaceId: string; actor?: Actor | null; requestId?: string | null }
export const auditCtx = (req: Request): AuditCtx => ({ workspaceId: String((req as any).workspaceId), actor: actorOf(req), requestId: (req as any).requestId ?? null });
export const systemCtx = (workspaceId: string): AuditCtx => ({ workspaceId, actor: null, requestId: null });

/**
 * Append one audit event. Best-effort by design: an audit-store hiccup must not undo
 * a publish that already happened — it is logged loudly instead, keyed by request id.
 */
export async function recordAudit(ctx: AuditCtx, action: string, resourceType: string, resourceId?: unknown, metadata: Record<string, any> = {}): Promise<void> {
  try {
    await MarketingAuditEvent.create({
      workspaceId: ctx.workspaceId,
      actorId: ctx.actor?.id ?? null,
      actorModel: ctx.actor ? ctx.actor.model : 'System',
      actorName: ctx.actor ? await actorName(ctx.actor) : 'System',
      action, resourceType,
      resourceId: resourceId === undefined || resourceId === null ? null : String(resourceId),
      requestId: ctx.requestId ?? null,
      metadata: redactMeta(metadata),
    });
  } catch (err) {
    console.error('[marketing/audit] FAILED to record', action, resourceType, resourceId, ctx.requestId, (err as any)?.message);
  }
}
