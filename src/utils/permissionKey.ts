/**
 * Module keys are compared ignoring letter case — everywhere.
 *
 * Why: the Module collection lowercases every key it stores (`key: { lowercase: true }`), so the keys the app
 * hands out and saves into roles / team members are lowercase ("salestargets", "fieldsales", "brandassets"…),
 * while the code that enforces them asks for the camelCase names it was written with ("salesTargets",
 * "fieldSales", "brandAssets"…). Compared exactly, those never matched, and a non-Admin member whose role
 * granted such a module was refused. Matching without regard to case fixes that for data already saved in
 * either spelling, with no migration.
 *
 * Use these instead of `p.module === 'x'` when looking at a permissions array — a guard test
 * (tests/unit/guards/permissionKeyCompare.test.ts) fails if an exact comparison creeps back in.
 */
export type ModuleAction = 'read' | 'write' | 'update' | 'delete';

type PermissionEntry = { module?: unknown; permission?: Partial<Record<ModuleAction, boolean>> | null };

/** Canonical form of a module key for comparing: lowercase. */
export const normModuleKey = (key: unknown): string => String(key ?? '').toLowerCase();

/** Same module, whatever the case of either key. */
export const sameModuleKey = (a: unknown, b: unknown): boolean => normModuleKey(a) === normModuleKey(b);

/**
 * Does this permissions array grant `action` on `module`? If the module somehow appears under two spellings,
 * either granting is enough (the entries describe the same module).
 */
export function grants(
  permissions: ReadonlyArray<PermissionEntry> | null | undefined,
  module: string,
  action: ModuleAction,
): boolean {
  const want = normModuleKey(module);
  return !!permissions?.some((p) => normModuleKey(p.module) === want && !!p.permission?.[action]);
}
