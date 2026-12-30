/**
 * What one workspace has switched off: the platform-wide list, plus its plan's rule, plus its own rule.
 * Used by the API gate, permission screens, search, public links and background jobs.
 */
import mongoose from 'mongoose';
import ModuleSwitchRule from '../models/ModuleSwitchRule';
import { expandOff } from '../config/globalModules';
import { storedOff } from './payments/moduleSwitch';

type Rules = { plan: Map<string, string[]>; workspace: Map<string, string[]> };
let cache: { at: number; rules: Rules } | null = null;
const TTL = 30_000;

export function invalidateSwitchRules(): void { cache = null; }

async function rules(): Promise<Rules> {
  if (cache && Date.now() - cache.at < TTL) return cache.rules;
  const out: Rules = { plan: new Map(), workspace: new Map() };
  for (const r of await ModuleSwitchRule.find({}).lean()) if (r.off?.length) out[r.scope].set(r.target, r.off);
  cache = { at: Date.now(), rules: out };
  return out;
}

const connected = () => mongoose.connection.readyState === 1;

/** For callers that already know the plan (the entitlement lookup itself). */
export async function offForTier(workspaceId: string, tier: string): Promise<string[]> {
  const global = await storedOff();
  if (!connected()) return expandOff(global);
  const r = await rules();
  return expandOff([...global, ...(r.plan.get(tier) || []), ...(r.workspace.get(String(workspaceId)) || [])]);
}

/** Everything effectively off for this workspace. */
export async function offFor(workspaceId: unknown): Promise<string[]> {
  if (!connected()) return [];
  const id = String(workspaceId || '');
  const [global, r] = await Promise.all([storedOff(), rules()]);
  let plan: string[] = [];
  // The plan is only looked up when some plan actually has a rule.
  if (id && r.plan.size) {
    const { getEntitlements } = await import('./entitlementService');
    plan = r.plan.get((await getEntitlements(id)).tier) || [];
  }
  return expandOff([...global, ...plan, ...(r.workspace.get(id) || [])]);
}

/** Is any of these switched off for the workspace? Never throws: a job or public page must not die on a lookup. */
export async function isSwitchedOff(workspaceId: unknown, ...keys: string[]): Promise<boolean> {
  try {
    const off = await offFor(workspaceId);
    return keys.some((k) => off.includes(k));
  } catch (err) {
    console.error('[moduleSwitch] lookup failed', err);
    return false;
  }
}

/** False only when nothing at all is switched off anywhere, so callers can skip their own lookups. */
export async function anythingOff(): Promise<boolean> {
  if (!connected()) return false;
  try {
    const [global, r] = await Promise.all([storedOff(), rules()]);
    return global.length > 0 || r.plan.size > 0 || r.workspace.size > 0;
  } catch (err) {
    console.error('[moduleSwitch] lookup failed', err);
    return false;
  }
}

export const NOT_AVAILABLE = 'This page isn’t available right now. Please contact the business directly.';

/** For public (no login) endpoints: answers with a friendly message when the owner's workspace has it switched off. */
export async function closedToPublic(res: { status(code: number): { json(body: unknown): unknown } }, workspaceId: unknown, key: string): Promise<boolean> {
  if (!(await isSwitchedOff(workspaceId, key))) return false;
  res.status(403).json({ code: 'MODULE_DISABLED', message: NOT_AVAILABLE });
  return true;
}
