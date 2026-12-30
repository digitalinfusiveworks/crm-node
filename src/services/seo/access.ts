import { Request } from 'express';
import SuperAdmin from '../../models/SuperAdmin';
import { hasAdminPermission, PermissionMap } from '../../config/adminPermissions';

export interface SeoActor {
  id: string;
  name: string;
  type: 'superadmin' | 'staff';
  can: { read: boolean; run: boolean; manage: boolean; remove: boolean; fixesRead: boolean; fixesWrite: boolean };
}

const names = new Map<string, { at: number; name: string }>();

async function superAdminName(id: string): Promise<string> {
  const hit = names.get(id);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.name;
  const doc = await SuperAdmin.findById(id).select('name').lean();
  const name = (doc as any)?.name || 'Super admin';
  names.set(id, { at: Date.now(), name });
  return name;
}

export function permissionsFlags(type: 'superadmin' | 'staff', perms?: PermissionMap) {
  if (type === 'superadmin') return { read: true, run: true, manage: true, remove: true, fixesRead: true, fixesWrite: true };
  const h = (m: string, a: any) => hasAdminPermission(perms, m, a);
  return {
    read: h('seoAudit', 'read'), run: h('seoAudit', 'write'), manage: h('seoAudit', 'update'), remove: h('seoAudit', 'delete'),
    fixesRead: h('seoFixes', 'read'), fixesWrite: h('seoFixes', 'write'),
  };
}

/**
 * Who is calling, and what they may do in the SEO module. Reads the request the admin-access middleware
 * has already authenticated — it adds no trust of its own.
 *   read    → see audits, reports, every issue            run    → run page audits, raise issues
 *   manage  → bulk/scheduled audits, assign, verify, templates, settings
 *   fixesRead / fixesWrite → developer: own issues; comment, add evidence, submit for review
 */
export async function getActor(req: Request): Promise<SeoActor> {
  const r = req as any;
  const id = String(r.userId || '');
  if (r.accountType === 'superadmin') return { id, name: await superAdminName(id), type: 'superadmin', can: permissionsFlags('superadmin') };
  const staff = r.adminStaff as { name: string; permissions: PermissionMap } | undefined;
  return { id, name: staff?.name || 'Staff', type: 'staff', can: permissionsFlags('staff', staff?.permissions) };
}
