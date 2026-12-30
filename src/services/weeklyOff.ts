import Shift from '../models/Shift';
import TeamMember from '../models/TeamMember';
import { getWorkspaceWeeklyOffDays } from '../controllers/shift';

/**
 * Weekly-off days per person.
 *
 * A team member works their OWN shift's days if one is assigned to them, otherwise the workspace's default shift —
 * exactly the rule of resolveShift() in controllers/shift.ts, but for many people at once (one query for the
 * shifts instead of one per person). Days are 0 = Sunday … 6 = Saturday; "off" is every day the shift doesn't work.
 *
 * A shift id that points at nothing falls back to the default, like resolveShift does when populate finds no shift.
 */
const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5];
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const offDaysOf = (workDays: number[]) => ALL_DAYS.filter((d) => !workDays.includes(d));

export interface MemberShiftRef { _id: unknown; shiftId?: unknown | null }

export async function getWeeklyOffDaysByMember(
  workspaceId: string,
  members: ReadonlyArray<MemberShiftRef>,
): Promise<{ defaultOff: number[]; byMember: Map<string, number[]> }> {
  const defaultOff = await getWorkspaceWeeklyOffDays(workspaceId);

  const shiftIds = [...new Set(members.map((m) => m.shiftId).filter(Boolean).map(String))];
  const shifts: Array<{ _id: unknown; workDays?: number[] }> = shiftIds.length
    ? await Shift.find({ _id: { $in: shiftIds } }).select('workDays').lean()
    : [];
  const offByShift = new Map(shifts.map((s) => [String(s._id), offDaysOf(s.workDays ?? DEFAULT_WORK_DAYS)]));

  const byMember = new Map<string, number[]>();
  for (const m of members) {
    byMember.set(String(m._id), (m.shiftId ? offByShift.get(String(m.shiftId)) : undefined) ?? defaultOff);
  }
  return { defaultOff, byMember };
}

/**
 * The same, for people you only have ids for (a leave request's requester, say). Looks up their `shiftId`
 * itself — including people who have since left or been archived, so an old request is still counted by the
 * shift its owner was on. An id that matches no member simply gets the workspace default.
 */
export async function getWeeklyOffDaysForMemberIds(
  workspaceId: string,
  memberIds: ReadonlyArray<unknown>,
): Promise<{ defaultOff: number[]; byMember: Map<string, number[]> }> {
  const ids = [...new Set(memberIds.filter(Boolean).map(String))];
  const found: Array<{ _id: unknown; shiftId?: unknown }> = ids.length
    ? await TeamMember.find({ _id: { $in: ids } }).select('shiftId').lean()
    : [];
  const shiftOf = new Map(found.map((m) => [String(m._id), m.shiftId ?? null]));
  return getWeeklyOffDaysByMember(workspaceId, ids.map((id) => ({ _id: id, shiftId: shiftOf.get(id) ?? null })));
}

/** True when two off-day lists are the same set of weekdays. */
export const sameOffDays = (a: number[], b: number[]) =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();
