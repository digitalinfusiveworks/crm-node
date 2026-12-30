import { problem } from '../services/performanceScoring';
export const same = (a: any, b: any) => String(a) === String(b);
export const assigned = (id: any, type: any, actor: any) => same(id, actor.id) && type === actor.type;
export const employee = (p: any, a: any) => a.type === 'TeamMember' && same(p.employeeId, a.id);
export const manager = (p: any, a: any) => assigned(p.managerId, p.managerType, a);
export function visibleParticipant(doc: any, a: any, rights: any) {
  const p = doc.toObject ? doc.toObject() : structuredClone(doc);
  delete p.pendingNotifications;
  const self = employee(p, a),
    reviewer = manager(p, a),
    peer = (p.peers || []).some((r: any) => assigned(r.reviewerId, r.reviewerType, a));
  if (!self && !reviewer && !rights.hr && !rights.reviewAccess && !peer) problem('Record not found.', 404);
  // A privileged HR employee still cannot read their own unreleased review through this projection.
  if (self) rights = {
    ...rights,
    hr: false, reviewAccess: false
  };
  const mine = (p.peers || []).filter((r: any) => assigned(r.reviewerId, r.reviewerType, a));
  if (peer && !self && !reviewer && !rights.hr && !rights.reviewAccess) return {
    _id: p._id,
    __v: p.__v,
    cycleId: p.cycleId,
    employeeName: p.employeeName,
    employeeId: p.employeeId,
    status: p.status,
    peers: mine.map((r: any) => ({
      ...r,
      reviewerId: undefined,
      reviewerType: undefined
    })),
    peerOnly: true
  };
  if (!self && p.self?.status !== 'SUBMITTED' && p.self?.status !== 'LOCKED') p.self = {
    status: p.self?.status || 'OPEN'
  };
  if (!reviewer) p.manager = {
    status: p.manager?.status || 'OPEN',
    ...((rights.hr || rights.reviewAccess) && ['SUBMITTED', 'LOCKED'].includes(p.manager?.status) ? {
      summary: p.manager.summary,
      goalRatings: p.manager.goalRatings,
      goalRatingReasons: p.manager.goalRatingReasons,
      ratingChanges: p.manager.ratingChanges,
      competencyRatings: p.manager.competencyRatings,
      answers: p.manager.answers
    } : {})
  };
  if (self && !reviewer && !rights.hr) p.manager = {
    status: p.manager?.status
  };
  p.feedback = (p.feedback || []).filter((f: any) => assigned(f.authorId, f.authorType, a) || f.visibility === 'EMPLOYEE_SHARED' && (self || reviewer || rights.hr) || f.visibility === 'REVIEW_TEAM' && (reviewer || rights.hr) || f.visibility === 'HR_RESTRICTED' && rights.hr);
  p.checkins = (p.checkins || []).map((c: any) => {
    if (!assigned(c.authorId, c.authorType, a)) delete c.privateNotes;
    return c;
  });
  const submitted = (p.peers || []).filter((r: any) => r.status === 'SUBMITTED');
  p.peerSummary = {
    submitted: submitted.length,
    assigned: (p.peers || []).length
  };
  if ((reviewer || rights.hr || rights.reviewAccess) && submitted.length >= (rights.peerMinimum || 3)) p.peerSummary.average = submitted.reduce((s: number, r: any) => s + r.rating, 0) / submitted.length;
  p.peers = (rights.hr ? p.peers : mine).map((r: any) => {
    if (!assigned(r.reviewerId, r.reviewerType, a)) {
      delete r.comments;
      delete r.rating;
    }
    return r;
  });
  if (self && !reviewer && !rights.hr) {
    p.appraisal = {
      status: !p.appraisal?.publications?.length ? 'NOT_RELEASED'
        : p.appraisal?.appeals?.some((r: any) => r.status === 'OPEN') ? 'APPEAL_OPEN'
        : p.appraisal.publications.at(-1).acknowledgedAt || p.appraisal.closedWithoutAcknowledgement ? 'COMPLETED'
        : 'ACKNOWLEDGEMENT_PENDING',
      publications: p.appraisal?.publications || [],
      appeals: (p.appraisal?.appeals || []).map((r: any) => ({
        ...r,
        internalNotes: undefined
      }))
    };
    p.history = (p.history || []).filter((h: any) => ['Appraisal published', 'Employee acknowledged', 'Appeal submitted', 'Appeal resolved', 'Development action saved'].includes(h.action));
    delete p.exceptions;
  }
  return p;
}
