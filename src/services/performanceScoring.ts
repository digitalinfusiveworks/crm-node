export function problem(message: string, status = 400): never {
  throw Object.assign(new Error(message), {
    status
  });
}
export function finite(value: any, label: string, min = 0, max = 1e12): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) problem(`${label}: enter a valid number.`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) problem(`${label} must be between ${min} and ${max}.`);
  return n;
}
export function rating(value: any): number { return finite(value, 'Rating', 1, 5); }
export function weights(values: number[]) {
  if (!values.length || values.some(v => !Number.isFinite(v) || v <= 0 || v > 100)) problem('Included weights must each be positive numbers no greater than 100%.');
  const total = values.reduce((a,v)=>a+v,0);
  if (total > 100 + 1e-9) problem(`Total weight is ${Number(total.toFixed(6))}%. Reduce it to 100% or less.`);
  if (total <= 99) problem(`Total weight is ${Number(total.toFixed(6))}%. Allocate more than 99% (up to 100%) before submitting.`);
}
// Normalize proportionally, then allocate remaining hundredths deterministically.
export function normalizedWeights(values: number[]): number[] {
  weights(values);
  const total = values.reduce((a,v)=>a+v,0), raw = values.map(v=>v/total*10000);
  const cents=raw.map(v=>Math.floor(v));
  const order=raw.map((v,i)=>({i,remainder:v-cents[i]})).sort((a,b)=>b.remainder-a.remainder||a.i-b.i);
  const remaining=10000-cents.reduce((a,v)=>a+v,0);
  for(let n=0;n<remaining;n++)cents[order[n%order.length].i]++;
  if(cents.some(v=>v<1))problem('Each normalized weight must be at least 0.01%. Increase very small allocations.');
  return cents.map(v=>v/100);
}
export function goalText(value: any, label: string, max: number, required = false) {
  if (value != null && typeof value !== 'string') problem(`${label} must be text.`);
  const v=String(value??'').trim();
  if(required&&!v)problem(`Enter ${label.toLowerCase()}.`);
  if(v.length>max)problem(`${label} must be ${max} characters or fewer.`);
  return v;
}
export function attainment(goal: any): number {
  let value: number;
  switch (goal.metric) {
    case 'HIGHER':
      if (!(goal.target > goal.baseline)) problem('Higher-is-better target must exceed baseline.');
      value = 100 * (goal.current - goal.baseline) / (goal.target - goal.baseline);
      break;
    case 'LOWER':
      if (!(goal.baseline > goal.target)) problem('Lower-is-better baseline must exceed target.');
      value = 100 * (goal.baseline - goal.current) / (goal.baseline - goal.target);
      break;
    case 'BINARY':
      value = goal.current === 1 ? 100 : 0;
      break;
    case 'MILESTONE':
      weights(goal.milestones.map((m: any) => m.weight));
      const shares=normalizedWeights(goal.milestones.map((m:any)=>m.weight));
      value = goal.milestones.reduce((s:number,m:any,i:number)=>s+(m.done?shares[i]:0),0);
      break;
    case 'MANUAL':
      return (rating(goal.manualRating) - 1) * 25;
    default:
      problem('Unsupported goal metric.');
  }
  if (!Number.isFinite(value)) problem('Goal calculation is not finite.');
  return Math.max(0, Math.min(150, value));
}
export function attainmentRating(a: number) {
  if(!Number.isFinite(a))problem('Goal attainment must be a valid number.');
  return Math.round((1+Math.max(0,Math.min(100,a))/25)*100)/100;
}
export function suggestedGoalRating(g: any) {
  return g.metric==='MANUAL' ? rating(g.manualRating) : attainmentRating(attainment(g));
}
export function validateConfig(config: any) {
  weights([config.goalWeight, config.competencyWeight, config.peerWeight].filter(v => v > 0));
  if (config.goalWeight < 0 || config.competencyWeight < 0 || config.peerWeight < 0) problem('Component weights cannot be negative.');
  if (config.goalWeight === 0) problem('This release requires a goal component.');
  if (config.competencyWeight > 0 && !config.competencies?.length) problem('Add competencies for the competency component.');
  if (config.peerWeight > 0 && config.peerMinimum < 3) problem('Peer scoring requires at least three respondents.');
}
export function calculate(participant: any, config: any) {
  validateConfig(config);
  const included = participant.goals.filter((g: any) => g.status !== 'CANCELLED');
  weights(included.map((g: any) => g.weight));
  if (included.some((g: any) => g.agreement !== 'APPROVED')) problem('Approve the included goal set before scoring.', 409);
  if (included.some((g: any) => !g.verified)) problem('Verify the evidence for every included goal before scoring.', 409);
  if (participant.manager.status !== 'SUBMITTED' && participant.manager.status !== 'LOCKED') problem('Submit the manager assessment first.', 409);
  if (config.requiredSelf && participant.self.status !== 'SUBMITTED' && participant.self.status !== 'LOCKED' && !participant.exceptions.some((e: any) => e.type === 'SELF_WAIVER')) problem('Self assessment or an authorized waiver is required.', 409);
  const normalized = normalizedWeights(included.map((g:any)=>g.weight));
  const goalScores = included.map((g: any, i: number) => ({
    id: String(g._id),
    version: g.version,
    weight: normalized[i],
    attainment: attainment(g),
    rating: rating(participant.manager.goalRatings[String(g._id)]),
    calculatedRating: suggestedGoalRating(g),
    overrideReason: participant.manager.goalRatingReasons?.[String(g._id)] || ''
  }));
  if(participant.manager.ratingPolicyVersion===2 && goalScores.some((g:any)=>Math.abs(g.rating-g.calculatedRating)>0.000001 && !g.overrideReason.trim())) problem('Explain every manager rating that differs from its suggested or verified quality rating.');
  const G = goalScores.reduce((a: number, g: any) => a + (g.rating - 1) * 25 * g.weight / 100, 0);
  const competencyScores = config.competencies.map((key: string) => ({
    key,
    rating: config.competencyWeight ? rating(participant.manager.competencyRatings[key]) : null
  }));
  const C = config.competencyWeight ? competencyScores.reduce((a: number, v: any) => a + (v.rating - 1) * 25, 0) / competencyScores.length : 0;
  const peers = participant.peers.filter((p: any) => p.status === 'SUBMITTED');
  if (config.peerWeight > 0 && peers.length < config.peerMinimum) problem(`At least ${config.peerMinimum} distinct peer submissions are required.`, 409);
  const F = config.peerWeight ? peers.reduce((a: number, p: any) => a + (rating(p.rating) - 1) * 25, 0) / peers.length : 0;
  const keys=['goalWeight','competencyWeight','peerWeight'].filter(k=>config[k]>0);
  const shares=normalizedWeights(keys.map(k=>config[k]));
  const effective:any={goalWeight:0,competencyWeight:0,peerWeight:0};keys.forEach((k,i)=>effective[k]=shares[i]);
  const score = (G * effective.goalWeight + C * effective.competencyWeight + F * effective.peerWeight) / 100;
  return {
    version: participant.manager.ratingPolicyVersion===2 ? 'performance-v2' : 'performance-v1',
    configVersion: config.version,
    goalScores,
    competencyScores,
    peerCount: peers.length,
    components: {
      goals: G,
      competencies: C,
      peers: F
    },
    weights: {
      goals: effective.goalWeight,
      competencies: effective.competencyWeight,
      peers: effective.peerWeight
    },
    score,
    rating: 1 + score / 25
  };
}
