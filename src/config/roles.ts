import Role, { AccessLevel } from '../models/Role';
import { buildFullPermissions, normalizePermissions } from './modules';

type ActionSet = Partial<{ read: boolean; write: boolean; update: boolean; delete: boolean }>;

// Per-module CRUD overrides for each default role. Any module not listed here
// defaults to all-false via normalizePermissions().
const DEFAULT_ROLE_TEMPLATES: Record<string, Record<string, ActionSet> | 'full'> = {
  Admin: 'full',
  Manager: {
    leads:     { read: true, write: true, update: true, delete: false },
    deals:     { read: true, write: true, update: true, delete: false },
    contacts:  { read: true, write: true, update: true, delete: false },
    campaigns: { read: true, write: false, update: false, delete: false },
    reports:   { read: true, write: false, update: false, delete: false },
    team:      { read: true, write: true, update: true, delete: false },
    settings:  { read: true, write: false, update: false, delete: false },
  },
  Rep: {
    leads:    { read: true, write: true, update: true, delete: false },
    deals:    { read: true, write: true, update: true, delete: false },
    contacts: { read: true, write: true, update: true, delete: false },
    reports:  { read: true, write: false, update: false, delete: false },
  },
  Marketing: {
    campaigns: { read: true, write: true, update: true, delete: false },
    marketing:      { read: true, write: true, update: true, delete: false },
    marketingInbox: { read: true, write: true, update: true, delete: false },
    marketingAi:    { read: true, write: true, update: false, delete: false },
    leads:     { read: true, write: true, update: false, delete: false },
    contacts:  { read: true, write: false, update: false, delete: false },
    reports:   { read: true, write: false, update: false, delete: false },
  },
  Viewer: {
    leads:     { read: true, write: false, update: false, delete: false },
    deals:     { read: true, write: false, update: false, delete: false },
    contacts:  { read: true, write: false, update: false, delete: false },
    campaigns: { read: true, write: false, update: false, delete: false },
    reports:   { read: true, write: false, update: false, delete: false },
  },
};

const DEFAULT_ROLE_DESCRIPTIONS: Record<string, string> = {
  Admin:     'Full access to every module',
  Manager:   'Manages leads, deals, contacts, and the team; read-only on reports and settings',
  Rep:       'Works leads, deals, and contacts; read-only on reports',
  Marketing: 'Runs campaigns and works leads; read-only on contacts and reports',
  Viewer:    'Read-only access across core modules',
};

// Authority tier for each starter role. Custom roles created later default to
// 'Executive' unless the caller specifies otherwise (see createRole).
const DEFAULT_ROLE_ACCESS_LEVELS: Record<string, AccessLevel> = {
  Admin:     'Admin',
  Manager:   'Manager',
  Rep:       'Executive',
  Marketing: 'Executive',
  Viewer:    'Executive',
};

const seedingInFlight = new Map<string, Promise<void>>();

// Called lazily (e.g. on first GET /api/roles) — seeds the five starter roles
// for a workspace if it doesn't have any roles yet. Safe to call concurrently.
export async function seedDefaultRolesForWorkspace(workspaceId: string): Promise<void> {
  const key = String(workspaceId);
  const existing = seedingInFlight.get(key);
  if (existing) return existing;

  const run = doSeed(workspaceId).finally(() => seedingInFlight.delete(key));
  seedingInFlight.set(key, run);
  return run;
}

async function doSeed(workspaceId: string): Promise<void> {
  const count = await Role.countDocuments({ workspaceId });
  if (count > 0) return;

  const docs = await Promise.all(
    Object.entries(DEFAULT_ROLE_TEMPLATES).map(async ([name, template]) => {
      const permissions = template === 'full'
        ? await buildFullPermissions()
        : await normalizePermissions(
            Object.entries(template).map(([module, permission]) => ({ module, permission }))
          );

      return {
        workspaceId,
        name,
        description: DEFAULT_ROLE_DESCRIPTIONS[name] || '',
        permissions,
        isDefault: true,
        accessLevel: DEFAULT_ROLE_ACCESS_LEVELS[name] || 'Executive',
      };
    })
  );

  try {
    // ordered:false → insert every role that doesn't exist yet, skip the rest.
    await Role.insertMany(docs, { ordered: false });
  } catch (err: any) {
   
    const writeErrors: any[] = err?.writeErrors || [];
    const onlyDuplicates =
      err?.code === 11000 &&
      (writeErrors.length === 0 || writeErrors.every((e) => (e?.code ?? e?.err?.code) === 11000));
    if (!onlyDuplicates) throw err;
  }
}