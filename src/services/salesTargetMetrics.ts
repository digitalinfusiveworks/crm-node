import Deal from '../models/Deal';
import { SalesTarget } from '../models/SalesTargets';
import User from '../models/User';
import { isRateMetric, measure } from '../utils/salesTargetCalculations';
import { fail } from './salesTargetAccess';
import { withJobLogging } from '../services/errorLogService';

type MemberContribution = {
  ownerId: string;
  ownerModel: string;
  name: string;
  actual: number;
  sampleSize: number | null;
  percentOfTarget: number | null;
};

type TargetMetrics = ReturnType<typeof measure> & { memberContributions?: MemberContribution[] };

async function liveMeasurements(targets: any[], workspaceId: string, currency: string, now = new Date(), includeContributions = false): Promise<TargetMetrics[]> {
  if (!targets.length) return [];
  const owners = new Map<string, any>();
  for (const t of targets) for (const p of t.participants) owners.set(`${p.ownerModel}:${p.ownerId}`, { ownerId: p.ownerId, ownerModel: p.ownerModel });
  if (!owners.size) return targets.map(t => measure(t, [], currency, now));

  const maxEnd = new Date(Math.max(...targets.map(t => +new Date(t.endDate))));
  const minStart = new Date(Math.min(...targets.map(t => +new Date(t.startDate))));
  const dates: any[] = [
    { stage: { $in: ['won', 'lost'] }, $or: [{ stageEnteredAt: { $gte: minStart } }, { 'activity.at': { $gte: minStart } }] },
    { expectedClose: { $gte: minStart, $lte: maxEnd } },
  ];
  if (targets.some(t => t.metric === 'incoming_conversion_rate'))
    dates.push({ createdAt: { $gte: minStart, $lte: maxEnd } });
  const deals = await Deal.find({ workspaceId, isDeleted: { $ne: true }, isSpam: { $ne: true },
    $and: [{ $or: Array.from(owners.values()) }, { $or: dates }],
  }).select('ownerId ownerModel stage value probability expectedClose createdAt stageEnteredAt activity').limit(25001).lean();
  if (deals.length > 25000) fail('This calculation covers more than 25,000 deals. Filter to a smaller owner scope.', 422);
  const dealsByOwner = new Map<string, any[]>();
  if (includeContributions) {
    for (const deal of deals) {
      const key = `${deal.ownerModel}:${deal.ownerId}`;
      const ownerDeals = dealsByOwner.get(key);
      if (ownerDeals) ownerDeals.push(deal);
      else dealsByOwner.set(key, [deal]);
    }
  }

  return targets.map(t => {
    const cutoff = now <= new Date(t.endDate) ? now : new Date(+new Date(t.endDate) + 1);
    const metrics = measure(t, deals, currency, cutoff);
    if (!includeContributions || t.ownerType !== 'Team') return metrics;

    const isRate = isRateMetric(t.metric);
    const memberContributions: MemberContribution[] = t.participants.map((person: any) => {
      const memberDeals = dealsByOwner.get(`${person.ownerModel}:${person.ownerId}`) || [];
      const member = measure({ ...t, participants: [person] }, memberDeals, currency, cutoff);
      // Each numerator counts against the team's deal sample so the shares add up to team achievement.
      const contribution = isRate
        ? member.actual * (member.sampleSize ?? 0) / (metrics.sampleSize || 1)
        : member.actual;
      return {
        ownerId: String(person.ownerId),
        ownerModel: person.ownerModel,
        name: person.name,
        actual: member.actual,
        sampleSize: member.sampleSize,
        percentOfTarget: metrics.sampleMet ? contribution / t.targetValue * 100 : null,
      };
    });
    return { ...metrics, memberContributions };
  });
}

function frozenMetrics(t: any) {
  const stored = t.allocationView ? t.finalMetrics?.allocations?.[String(t.allocationId)] : t.finalMetrics?.target;
  if (!stored) return undefined;
  const state = t.status !== 'Active' ? t.status : stored.sampleMet === false ? 'Insufficient Deals'
    : stored.actual >= t.targetValue ? 'Achieved' : 'Below Target';
  return { ...stored, state, calculatedAt: t.finalMetrics.capturedAt };
}

export async function measurements(targets: any[], workspaceId: string, currency: string, detailActorId?: string) {
  const frozen = targets.map(frozenMetrics);
  const live = await liveMeasurements(targets.filter((_, i) => !frozen[i]), workspaceId, currency, new Date(), detailActorId !== undefined);
  let index = 0;
  return targets.map((t, i) => {
    const { finalMetrics, teamSummary, ...row } = t;
    if (teamSummary) {
      delete row.createdBy;
      row.participants = [];
    }
    const { memberContributions, ...metrics } = frozen[i] || live[index++];
    const contributions: MemberContribution[] | undefined = frozen[i] ? finalMetrics.memberContributions : memberContributions;
    return {
      ...row,
      ...(teamSummary ? { teamSummary } : {}),
      finalizedAt: frozen[i] ? finalMetrics.capturedAt : null,
      metrics,
      ...(detailActorId !== undefined && row.ownerType === 'Team' && {
        memberContributions: contributions?.filter(person =>
          !teamSummary || (person.ownerModel === 'TeamMember' && person.ownerId === detailActorId)) ?? null,
      }),
    };
  });
}

export async function finalizeEndedTargets(now = new Date()) {
  const filter = { isDeleted: false, status: { $in: ['Active', 'Completed'] as const }, 'finalMetrics.capturedAt': null, endDate: { $lt: now } };
  const targets = SalesTarget.find(filter).select('-history').sort({ endDate: 1 }).lean().cursor();
  for await (const target of targets) {
    try {
      const owner = await User.findById(target.workspaceId).select('currency').lean();
      const allocations = target.allocations.map(a => ({
        ...target, ownerType: 'Individual', targetValue: a.value,
        participants: [{ ownerId: a.ownerId, ownerModel: a.ownerModel }],
      }));
      const [total, ...shares] = await liveMeasurements([target, ...allocations], String(target.workspaceId), owner?.currency || 'INR', now, true);
      const { memberContributions, ...targetMetrics } = total;
      const finalMetrics = { capturedAt: now, target: targetMetrics, memberContributions,
        allocations: Object.fromEntries(target.allocations.map((a, index) => [String(a._id), shares[index]])) };
      await SalesTarget.updateOne({ ...filter, _id: target._id, version: target.version }, { $set: { finalMetrics } });
    } catch (error) {
      console.error('[salesTargets/finalize]', target._id, error);
    }
  }
}

export function startSalesTargetFinalization() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await finalizeEndedTargets();
    } catch (error) {
      console.error('[salesTargets/finalize]', error);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(withJobLogging('salesTargetFinalization', run), 60000).unref();
}
