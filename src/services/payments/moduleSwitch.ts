/**
 * The platform-wide module switch. The SuperAdmin can turn a module (CRM, HRMS, Finance …) off for the whole product:
 * it then disappears for every workspace: not in the menus, not behind any API, not in the calculator, not in a trial.
 * Pure helpers + a small cache of the switched-off list (BillingModule.platformEnabled === false).
 */
import BillingModule from '../../models/BillingModule';
import { MODULE_KEYS, ModuleKey } from '../../config/billingModules';
import { GLOBAL_MODULE_KEYS, GLOBAL_PART_KEYS, expandOff, globalModuleOfPermission, isPermissionOff } from '../../config/globalModules';
import { getPricingSettings } from './pricingSettings';

let cache: { at: number; all: string[] } | null = null;
const TTL = 30_000;

/** The keys as the SuperAdmin saved them: modules ("crm") and parts ("crm.forms"), plus any older BillingModule switch. */
export async function storedOff(force = false): Promise<string[]> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.all;
  const [rows, settings] = await Promise.all([BillingModule.find({ platformEnabled: false }).select('key').lean(), getPricingSettings(true)]);
  const known = [...GLOBAL_MODULE_KEYS, ...GLOBAL_PART_KEYS, ...(MODULE_KEYS as readonly string[])];
  const all = [...new Set([...rows.map((r: any) => String(r.key)), ...(((settings as any)?.globalOff as string[]) || [])])].filter((k) => known.includes(k));
  cache = { at: Date.now(), all };
  return all;
}

/** Everything effectively off (see expandOff). */
export async function globalOff(force = false): Promise<string[]> {
  return expandOff(await storedOff(force));
}

/** The switched-off modules that are also sold (billing modules): they leave the calculator, trials and purchases. */
export async function disabledModules(force = false): Promise<ModuleKey[]> {
  return (await globalOff(force)).filter((k): k is ModuleKey => (MODULE_KEYS as readonly string[]).includes(k));
}

export function invalidateModuleSwitch(): void { cache = null; }

/** The list without the switched-off modules (pure). */
export function withoutDisabled<T extends string>(keys: readonly T[], disabled: readonly string[]): T[] {
  return keys.filter((k) => !disabled.includes(k));
}

/** Which module a permission key belongs to (null = always shown). Kept under this name for existing callers. */
export const billingModuleOfPermission = globalModuleOfPermission;

/** Modules and parts that are off never lose their saved permissions: keep what was there for hidden keys. */
export async function keepHiddenPermissions<T extends { module: string; permission?: unknown }>(next: T[], previous: ReadonlyArray<{ module: string; permission?: any }> | null | undefined, workspaceId: unknown): Promise<T[]> {
  const { offFor } = await import('../workspaceSwitch');
  const off = await offFor(workspaceId);
  if (!off.length || !previous?.length) return next;
  return next.map((p) => {
    if (!isPermissionOff(p.module, off)) return p;
    const old = previous.find((o) => o.module.toLowerCase() === p.module.toLowerCase());
    if (!old?.permission) return p;
    const { read, write, update, delete: del } = old.permission;
    return { ...p, permission: { read: !!read, write: !!write, update: !!update, delete: !!del } };
  });
}
