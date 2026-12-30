import WFHRequest from '../models/WFHRequest';
import { wfhRequiredHours } from '../utils/wfhRules';
import { addDaysToDateKey, istDateKey } from '../utils/istDate';

/** "memberId|YYYY-MM-DD" → required hours, only for days where an approved half-day WFH lowers them. */
export async function halfDayWfhHours(
  memberIds: any[], from: Date, to: Date,
  thresholds: { minimumPresentHours: number; minimumHalfDayHours: number },
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!memberIds.length) return result;
  const requests: any[] = await WFHRequest.find({
    requestedBy: { $in: memberIds }, status: 'approved', startDate: { $lte: to }, endDate: { $gte: from },
  }).select('requestedBy startDate endDate isHalfDay halfDayPeriod').lean();

  const slots = new Map<string, any[]>();
  const [first, last] = [istDateKey(from), istDateKey(to)];
  for (const r of requests) {
    const end = istDateKey(r.endDate);
    for (let key = istDateKey(r.startDate); key <= end && key <= last; key = addDaysToDateKey(key, 1)) {
      if (key < first) continue;
      const id = `${r.requestedBy}|${key}`;
      slots.set(id, [...(slots.get(id) ?? []), r]);
    }
  }
  for (const [id, list] of slots) {
    const { requiredHours, halfDayOnly } = wfhRequiredHours(list, thresholds);
    if (halfDayOnly) result.set(id, requiredHours);
  }
  return result;
}
