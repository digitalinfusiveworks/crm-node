import SuperAdmin from '../models/SuperAdmin';
import AdminStaff from '../models/AdminStaff';

/**
 * Names for records that can be created/changed by either the super admin or a
 * staff/author account. Mongoose `populate` only follows one model, so these
 * references are resolved here against both collections.
 */
export interface AdminPerson { _id: unknown; name: string; email: string }

export async function resolveAdminPeople(ids: Array<unknown>): Promise<Map<string, AdminPerson>> {
  const unique = Array.from(new Set(ids.filter(Boolean).map(String)));
  const map = new Map<string, AdminPerson>();
  if (unique.length === 0) return map;
  const [admins, staff] = await Promise.all([
    SuperAdmin.find({ _id: { $in: unique } }).select('name email').lean(),
    AdminStaff.find({ _id: { $in: unique } }).select('name email').lean(),
  ]);
  [...admins, ...staff].forEach((p: any) => map.set(String(p._id), p));
  return map;
}

/** Replaces `row[field]` (an id) with `{ _id, name, email }`, or null if that person no longer exists. */
export async function withAdminPerson<T extends Record<string, any>>(rows: T[], field = 'changedBy'): Promise<T[]> {
  const people = await resolveAdminPeople(rows.map((r) => r[field]));
  return rows.map((r) => ({ ...r, [field]: people.get(String(r[field])) || null }));
}
