import WorkspaceSession from '../models/WorkspaceSession';
import { getEntitlements } from './entitlementService';

/**
 * One person at a time. After a free trial ends without a purchase, or a bought plan runs out, the workspace keeps its people (the
 * trial's seats) but only ONE of them can be signed in and working at a time, until a plan is bought. Whoever signs in first holds the
 * place; it is kept while they keep using the app and released when they sign out or have been idle for SESSION_IDLE_MS.
 */
export const SESSION_IDLE_MS = Math.max(1, Number(process.env.SINGLE_SESSION_IDLE_MINUTES) || 5) * 60_000;
const REFRESH_EVERY_MS = 30_000;

export const SINGLE_SESSION_BODY = {
  code: 'SINGLE_SESSION',
  message: 'Another team member is using this workspace right now. Until a plan is bought only one person can be signed in at a time. Try again in a few minutes, or ask your workspace owner to buy a plan.',
};

export const holderKey = (accountType: string | undefined, id: unknown): string => `${accountType === 'member' ? 'm' : 'o'}:${String(id)}`;

/** Pure: may `who` use the place, given the current holder? */
export function slotDecision(slot: { holderId?: string; seenAt?: Date | string | number } | null | undefined, who: string, now: number, idleMs = SESSION_IDLE_MS): 'free' | 'mine' | 'busy' {
  if (!slot || !slot.holderId) return 'free';
  if (slot.holderId === who) return 'mine';
  const seen = slot.seenAt ? new Date(slot.seenAt).getTime() : 0;
  return now - seen >= idleMs ? 'free' : 'busy';
}

const recent = new Map<string, { who: string; at: number }>();

/** Takes (or keeps) the place for `who`. Atomic: two people signing in at the same moment cannot both get it. */
export async function claimSlot(workspaceId: unknown, who: string, now = Date.now()): Promise<boolean> {
  const ws = String(workspaceId);
  const hit = recent.get(ws);
  if (hit && hit.who === who && now - hit.at < REFRESH_EVERY_MS) return true;
  try {
    await (WorkspaceSession as any).findOneAndUpdate(
      { workspaceId: ws, $or: [{ holderId: who }, { seenAt: { $lt: new Date(now - SESSION_IDLE_MS) } }] },
      { $set: { holderId: who, seenAt: new Date(now) } },
      { upsert: true, returnDocument: 'after' },
    );
    recent.set(ws, { who, at: now });
    return true;
  } catch (err: any) {
    if (err && (err.code === 11000 || /E11000/.test(String(err.message)))) { recent.delete(ws); return false; }   // someone else holds it
    throw err;
  }
}

/** Gives the place up (sign-out). */
export async function releaseSlot(workspaceId: unknown, who: string): Promise<void> {
  const ws = String(workspaceId);
  recent.delete(ws);
  try { await (WorkspaceSession as any).deleteOne({ workspaceId: ws, holderId: who }); } catch { /* best effort */ }
}

/** Workspaces whose trial or plan ended are limited to one person at a time. Anyone else gets false and must wait. */
export async function mayUseWorkspace(workspaceId: unknown, who: string): Promise<boolean> {
  if (!workspaceId) return true;
  const ent = await getEntitlements(workspaceId as any);
  if (!ent.singleSession) return true;
  return claimSlot(workspaceId, who);
}

export function forgetSlots(): void { recent.clear(); }
