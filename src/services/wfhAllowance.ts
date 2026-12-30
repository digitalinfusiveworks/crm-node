import WFHRequest from '../models/WFHRequest';
import { getHolidayMap } from './holidayService';
import { istMonthRange } from '../utils/istDate';
import { workingDateKeys } from '../utils/workingDays';
import { wfhDaysByMonth } from '../utils/wfhRules';

/**
 * WFH days a person has used or has waiting for approval, per month ("YYYY-MM"), for the months asked about.
 * Counts their own pending + approved requests only: rejected and cancelled ones are free again, and days an
 * admin ASSIGNED (`isAssigned`) never use up the person's monthly allowance. Days are counted by the person's own
 * weekly-off days and the workspace holidays, and a half-day request is 0.5.
 */
export async function wfhUsedByMonth(
  workspaceId: any,
  memberId: any,
  weeklyOffDays: number[],
  months: string[],
): Promise<Record<string, number>> {
  const used: Record<string, number> = {};
  if (months.length === 0) return used;
  const sorted = [...months].sort();
  const from = istMonthRange(sorted[0]).from;
  const to = istMonthRange(sorted[sorted.length - 1]).to;

  const rows: any[] = (await WFHRequest.find({
    requestedBy: memberId,
    status: { $in: ['pending', 'approved'] },
    isAssigned: { $ne: true },
    startDate: { $lte: to },
    endDate: { $gte: from },
  })) || [];
  if (rows.length === 0) return used;

  const holidays = await getHolidayMap(workspaceId, from, to);
  for (const r of rows) {
    const keys = workingDateKeys(r.startDate, r.endDate, weeklyOffDays, holidays);
    for (const [month, n] of Object.entries(wfhDaysByMonth(keys, r.isHalfDay ? 0.5 : 1))) {
      if (months.includes(month)) used[month] = (used[month] ?? 0) + n;
    }
  }
  return used;
}
