import LeaveType from '../models/LeaveType';
import LeaveBalance from '../models/LeaveBalance';
import TeamMember from '../models/TeamMember';
import { creditModeOf, nextMonthlyShare } from '../utils/leaveCredit';
import { istYearMonth } from '../utils/istDate';
import { BALANCE_MEMBER_STATUSES, computeMissingSeeds, insertMissingBalances } from './leaveBalanceService';

/**
 * Credits this month's share of every monthly leave type. Safe to run any number of times:
 * `accrualMonthsCredited` remembers which months a balance already received.
 * Narrow it with workspaceId / memberId / typeId (new member, new type).
 */
export async function creditMonthlyLeave(
  only: { workspaceId?: string; memberId?: string; typeId?: string } = {},
  now: Date = new Date(),
): Promise<number> {
  const { year, month } = istYearMonth(now);
  const typeFilter: Record<string, unknown> = { isActive: true };
  if (only.workspaceId) typeFilter.workspaceId = only.workspaceId;
  if (only.typeId) typeFilter._id = only.typeId;
  const types = (await LeaveType.find(typeFilter).select('_id workspaceId name daysPerYear isSystemDefault creditMode'))
    .filter((t: any) => creditModeOf(t) === 'monthly' && t.daysPerYear > 0);

  const byWorkspace = new Map<string, any[]>();
  for (const t of types as any[]) {
    const key = String(t.workspaceId);
    byWorkspace.set(key, [...(byWorkspace.get(key) ?? []), t]);
  }

  let credited = 0;
  for (const [workspaceId, list] of byWorkspace) {
    const memberFilter: Record<string, unknown> = {
      invitedBy: workspaceId, status: { $in: BALANCE_MEMBER_STATUSES }, isDeleted: { $ne: true },
    };
    if (only.memberId) memberFilter._id = only.memberId;
    const memberIds = (await TeamMember.find(memberFilter).select('_id')).map((m: any) => m._id);
    if (!memberIds.length) continue;

    const scope = { teamMemberId: { $in: memberIds }, leaveTypeId: { $in: list.map((t) => t._id) }, year };
    const existing = await LeaveBalance.find(scope).select('teamMemberId leaveTypeId');
    await insertMissingBalances(computeMissingSeeds({
      workspaceId, year, memberIds, types: list,
      existingKeys: new Set(existing.map((b: any) => `${b.teamMemberId}|${b.leaveTypeId}`)),
    }));

    const due = await LeaveBalance.find({ ...scope, accrualMonthsCredited: { $ne: month } })
      .select('_id leaveTypeId accrualMonthsCredited');
    if (!due.length) continue;
    const perYear = new Map(list.map((t) => [String(t._id), t.daysPerYear as number]));
    const res: any = await LeaveBalance.bulkWrite(due.map((b: any) => ({
      updateOne: {
        filter: { _id: b._id, accrualMonthsCredited: { $ne: month } },
        update: {
          $inc: { allocated: nextMonthlyShare(perYear.get(String(b.leaveTypeId)) ?? 0, b.accrualMonthsCredited?.length ?? 0) },
          $push: { accrualMonthsCredited: month },
        },
      },
    })) as any);
    credited += res?.modifiedCount ?? 0;
  }
  return credited;
}

/**
 * One-time: give older leave types a creditMode. A type that becomes monthly has ALREADY been given
 * in full this year, so those balances are left as they are and marked as credited up to this month.
 */
export async function backfillCreditModes(now: Date = new Date()): Promise<number> {
  const { year, month } = istYearMonth(now);
  const legacy = await LeaveType.find({ creditMode: { $exists: false } }).select('_id name isSystemDefault');
  for (const type of legacy as any[]) {
    const mode = creditModeOf(type);
    if (mode === 'monthly' && !type.isSystemDefault) await markCreditedUpTo(type._id, year, month);
    await LeaveType.updateOne({ _id: type._id }, { $set: { creditMode: mode } });
  }
  return legacy.length;
}

/** Marks Jan…`month` as already given, without changing any balance. */
export async function markCreditedUpTo(leaveTypeId: unknown, year: number, month: number): Promise<void> {
  await LeaveBalance.updateMany(
    { leaveTypeId: leaveTypeId as any, year, accrualMonthsCredited: { $size: 0 } },
    { $set: { accrualMonthsCredited: Array.from({ length: month + 1 }, (_, i) => i) } },
  );
}
