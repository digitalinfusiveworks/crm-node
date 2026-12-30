export const DELIVERY_STAGES = ['NOT_STARTED','IN_PROGRESS','PARTIALLY_COMPLETED','READY_FOR_REVIEW','REWORK_IN_PROGRESS'] as const;
export const WORK_STATUSES = ['ON_TRACK','AT_RISK','BLOCKED','ON_HOLD','WAITING_FOR_INPUT','WAITING_FOR_DEPENDENCY'] as const;
export function goalProgressState(g: any, b: any) {
  const stage=b.deliveryStage;
  if (stage!==undefined && !DELIVERY_STAGES.includes(stage)) throw Object.assign(new Error('Choose a valid deliverable progress stage.'),{status:400});
  const work=b.workStatus ?? (b.status==='AT_RISK' ? 'AT_RISK' : 'ON_TRACK');
  if (!WORK_STATUSES.includes(work)) throw Object.assign(new Error('Choose a valid work status.'),{status:400});
  if (g.metric==='BINARY' && stage) g.current=stage==='READY_FOR_REVIEW'?1:0;
  const reached=g.metric==='HIGHER'?g.current>=g.target:g.metric==='LOWER'?g.current<=g.target:g.metric==='BINARY'?g.current===1:g.metric==='MILESTONE'?g.current>=100:stage==='READY_FOR_REVIEW'||b.status==='COMPLETED';
  if (stage==='READY_FOR_REVIEW' && !reached) throw Object.assign(new Error('Reach the target or complete all milestones before marking the deliverable ready for review.'),{status:400});
  if (stage==='NOT_STARTED' && g.metric!=='MANUAL' && g.current!==g.baseline && !(g.metric==='BINARY'&&g.current===0)) throw Object.assign(new Error('Recorded progress already exists. Choose In progress, Partially completed or Rework in progress.'),{status:400});
  g.deliveryStage=stage || (reached?'READY_FOR_REVIEW':undefined) || (b.status==='NOT_STARTED' || g.status==='NOT_STARTED' && g.current===(g.baseline || 0)?'NOT_STARTED':'IN_PROGRESS');
  g.workStatus=work;
  g.status=(stage?stage==='READY_FOR_REVIEW':reached)?'COMPLETED':g.deliveryStage==='NOT_STARTED'?'NOT_STARTED':work==='AT_RISK'?'AT_RISK':'IN_PROGRESS';
}
