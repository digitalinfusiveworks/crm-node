import TeamMember from '../models/TeamMember';

/**
 * Before the `isEmployee` flag existed every team member was treated as an
 * employee. To change nothing for existing workspaces, mark every member that
 * has no flag yet as an employee - once. Idempotent: it only touches documents
 * where the field is missing, so a member later removed from employees
 * (isEmployee: false) is never flipped back, and new members (default false)
 * are left alone.
 */
export async function backfillEmployeeFlag(): Promise<void> {
  try {
    const r = await TeamMember.updateMany({ isEmployee: { $exists: false } }, { $set: { isEmployee: true } });
    if (r.modifiedCount) console.log(`[employee-flag] marked ${r.modifiedCount} existing team member(s) as employees`);
  } catch (err) {
    console.error('[employee-flag] backfill failed', err);
  }
}
