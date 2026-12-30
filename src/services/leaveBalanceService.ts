import LeaveType from '../models/LeaveType';
import LeaveBalance from '../models/LeaveBalance';
import TeamMember from '../models/TeamMember';
import { istYearMonth } from '../utils/istDate';
import { creditModeOf } from '../utils/leaveCredit';

/**
 * Single place that creates LeaveBalance records.
 *
 * Why this exists: balances used to be created in only a few spots (invite, new
 * leave type for *active* members, the Jan-1 job). A member who was still
 * `pending` when a leave type was added, or who was reactivated, silently ended
 * up with no balance for that type and it never healed — the Leave page then
 * showed "0 / 0" for them.
 *
 * Every function here is IDEMPOTENT: it only inserts records that are missing
 * (upsert + $setOnInsert on the unique member/type/year key) and never changes
 * an existing balance. Safe to call repeatedly and from several places at once.
 */

/** Members that should hold balances: active ones, plus pending ones so they are
 *  ready the moment they log in. Suspended/archived/deleted members are excluded. */
export const BALANCE_MEMBER_STATUSES: Array<'active' | 'pending'> = ['active', 'pending'];

export interface BalanceSeed {
  workspaceId: any;
  teamMemberId: any;
  leaveTypeId: any;
  year: number;
  allocated: number;
}

interface TypeLike {
  _id: any;
  daysPerYear: number;
  isSystemDefault?: boolean;
  name?: string;
  creditMode?: string | null;
}

/** Monthly types start at 0 and grow each month; the others are given in full for the year. */
export function initialAllocation(type: Pick<TypeLike, 'daysPerYear' | 'isSystemDefault' | 'name' | 'creditMode'>): number {
  return creditModeOf(type) === 'monthly' ? 0 : type.daysPerYear;
}

/**
 * Pure: which (member, type) pairs have no balance yet?
 * `existingKeys` holds `${memberId}|${typeId}` for balances that already exist.
 */
export function computeMissingSeeds(args: {
  workspaceId: any;
  year: number;
  memberIds: any[];
  types: TypeLike[];
  existingKeys: Set<string>;
}): BalanceSeed[] {
  const { workspaceId, year, memberIds, types, existingKeys } = args;
  const seeds: BalanceSeed[] = [];
  for (const memberId of memberIds) {
    for (const t of types) {
      if (existingKeys.has(`${memberId}|${t._id}`)) continue;
      seeds.push({
        workspaceId,
        teamMemberId: memberId,
        leaveTypeId: t._id,
        year,
        allocated: initialAllocation(t),
      });
    }
  }
  return seeds;
}

function isDuplicateKeyOnly(err: any): boolean {
  if (err?.code === 11000) return true;
  const writeErrors = err?.writeErrors;
  if (Array.isArray(writeErrors) && writeErrors.length) {
    return writeErrors.every((e: any) => (e?.code ?? e?.err?.code) === 11000);
  }
  return false;
}

/**
 * Inserts the given seeds, skipping any that already exist. Returns how many
 * were created. A duplicate-key race with another writer is harmless and
 * ignored; any OTHER failure is logged loudly (it used to be swallowed) and
 * returns 0 so callers like "invite member" are not turned into a 500.
 */
export async function insertMissingBalances(seeds: BalanceSeed[]): Promise<number> {
  if (!seeds.length) return 0;
  const ops = seeds.map((s) => ({
    updateOne: {
      filter: { teamMemberId: s.teamMemberId, leaveTypeId: s.leaveTypeId, year: s.year },
      update: {
        $setOnInsert: {
          workspaceId: s.workspaceId,
          teamMemberId: s.teamMemberId,
          leaveTypeId: s.leaveTypeId,
          year: s.year,
          allocated: s.allocated,
          carriedOver: 0,
          used: 0,
          accrualMonthsCredited: [],
        },
      },
      upsert: true,
    },
  }));
  try {
    const res: any = await LeaveBalance.bulkWrite(ops as any, { ordered: false });
    return res?.upsertedCount ?? 0;
  } catch (err: any) {
    if (isDuplicateKeyOnly(err)) return err?.result?.upsertedCount ?? 0;
    console.error('[leaveBalances] failed to create balances:', err);
    return 0;
  }
}

/** Make sure ONE member has a balance for every active leave type this year. */
export async function ensureBalancesForMember(
  workspaceId: string,
  teamMemberId: string,
  year: number = istYearMonth(new Date()).year,
): Promise<number> {
  const [types, existing] = await Promise.all([
    LeaveType.find({ workspaceId, isActive: true }).select('_id name daysPerYear isSystemDefault creditMode'),
    LeaveBalance.find({ teamMemberId, year }).select('leaveTypeId'),
  ]);
  if (!types.length) return 0;
  const existingKeys = new Set(existing.map((b: any) => `${teamMemberId}|${b.leaveTypeId}`));
  const seeds = computeMissingSeeds({ workspaceId, year, memberIds: [teamMemberId], types, existingKeys });
  return insertMissingBalances(seeds);
}

/** Make sure EVERY eligible member of a workspace has a balance for ONE leave type. */
export async function ensureBalancesForType(
  workspaceId: string,
  leaveTypeId: string,
  year: number = istYearMonth(new Date()).year,
): Promise<number> {
  const [type, members, existing] = await Promise.all([
    LeaveType.findOne({ _id: leaveTypeId, workspaceId }).select('_id name daysPerYear isSystemDefault creditMode'),
    TeamMember.find({
      invitedBy: workspaceId,
      status: { $in: BALANCE_MEMBER_STATUSES },
      isDeleted: { $ne: true },
    }).select('_id'),
    LeaveBalance.find({ workspaceId, leaveTypeId, year }).select('teamMemberId'),
  ]);
  if (!type || !members.length) return 0;
  const existingKeys = new Set(existing.map((b: any) => `${b.teamMemberId}|${leaveTypeId}`));
  const seeds = computeMissingSeeds({
    workspaceId,
    year,
    memberIds: members.map((m: any) => m._id),
    types: [type],
    existingKeys,
  });
  return insertMissingBalances(seeds);
}

/**
 * Whole-database repair: for every workspace, create any balance that is
 * missing for the year. This is the safety net — whatever path a member took
 * (invited before types existed, reactivated, a failed insert…), this heals it.
 */
export async function repairMissingLeaveBalances(
  year: number = istYearMonth(new Date()).year,
): Promise<{ workspaces: number; created: number }> {
  const workspaceIds = await LeaveType.distinct('workspaceId', { isActive: true });
  let created = 0;

  for (const workspaceId of workspaceIds) {
    const [types, members, existing] = await Promise.all([
      LeaveType.find({ workspaceId, isActive: true }).select('_id name daysPerYear isSystemDefault creditMode'),
      TeamMember.find({
        invitedBy: workspaceId,
        status: { $in: BALANCE_MEMBER_STATUSES },
        isDeleted: { $ne: true },
      }).select('_id'),
      LeaveBalance.find({ workspaceId, year }).select('teamMemberId leaveTypeId'),
    ]);
    if (!types.length || !members.length) continue;

    const existingKeys = new Set(existing.map((b: any) => `${b.teamMemberId}|${b.leaveTypeId}`));
    const seeds = computeMissingSeeds({
      workspaceId,
      year,
      memberIds: members.map((m: any) => m._id),
      types,
      existingKeys,
    });
    const n = await insertMissingBalances(seeds);
    if (n) console.log(`[leaveBalances] workspace ${workspaceId}: created ${n} missing balance(s) for ${year}`);
    created += n;
  }

  return { workspaces: workspaceIds.length, created };
}
