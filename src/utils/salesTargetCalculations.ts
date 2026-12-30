export const METRICS = [
  { key: 'revenue', label: 'Won deal value', unit: 'currency' },
  { key: 'deals_won', label: 'Deals won', unit: 'count' },
  { key: 'pipeline_value', label: 'Open pipeline value', unit: 'currency' },
  { key: 'qualified_opportunities', label: 'Qualified open deals', unit: 'count' },
  { key: 'win_rate', label: 'Closed deal win rate', unit: 'percent' },
  { key: 'incoming_conversion_rate', label: 'Incoming deal conversion rate', unit: 'percent' },
];
export const isRateMetric = (metric: string) => metric === 'win_rate' || metric === 'incoming_conversion_rate';
export const isCountMetric = (metric: string) => metric === 'deals_won' || metric === 'qualified_opportunities';
export function rate(won: number, total: number) { return total ? won / total * 100 : 0; }

export function parseMoney(raw: unknown, defaultCurrency: string): { amount: number; currency: string } | null {
  let text = String(raw ?? '').trim().toUpperCase();
  let currency = defaultCurrency;
  const code = text.match(/^(INR|USD|EUR|GBP|AUD|CAD|SGD|AED|JPY|CNY)\s*/);
  const symbol = text.match(/^[₹$€£]/);
  if (code) { currency = code[1]; text = text.slice(code[0].length); }
  else if (symbol) { currency = ({ '₹': 'INR', '$': 'USD', '€': 'EUR', '£': 'GBP' } as any)[symbol[0]]; text = text.slice(1); }
  text = text.replace(/[\s,]/g, '');
  const match = text.match(/^(\d+(?:\.\d+)?)(K|M|B|L|LAKH|CR|CRORE)?$/);
  if (!match) return null;
  const scale: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, L: 1e5, LAKH: 1e5, CR: 1e7, CRORE: 1e7 };
  const amount = Number(match[1]) * (scale[match[2]] || 1);
  return Number.isFinite(amount) ? { amount, currency } : null;
}
export function closeDate(deal: any): Date | null {
  // General edit logs explicitly record a stage change. Prefer latest stage evidence
  // rather than updatedAt, which also changes on notes, follow-ups and comments.
  const eventsByDate = (deal.activity || [])
    .map((a: any) => ({
      stage: ['won', 'lost'].includes(a.type) ? a.type
        : a.text?.match(/(?:^Moved from \w+ → |^Updated (?:.*?, )?stage → |^stage → )(lead|qual|prop|neg|won|lost)(?: on|,|$)/)?.[1],
      date: new Date(a.at),
    }))
    .filter((a: any) => a.stage && Number.isFinite(+a.date))
    .sort((a: any, b: any) => +b.date - +a.date);
  let recorded: Date | undefined;
  for (const event of eventsByDate) {
    if (event.stage !== deal.stage) break;
    recorded = event.date;
  }
  if (recorded) return recorded;
  // Creation and Mongoose createdAt can differ by milliseconds. The existing
  // controller gives the creation activity and initial stageEnteredAt the same time.
  const events = deal.activity || [];
  const creation = events.find((a: any) => a.type === 'created' && +new Date(a.at) === +new Date(deal.stageEnteredAt));
  const changedStage = events.some((a: any) => ['moved', 'won', 'lost'].includes(a.type) || /stage → /.test(a.text || ''));
  if (creation && !changedStage && Number.isFinite(+new Date(creation.at))) return new Date(creation.at);
  // Older imported rows may have identical creation and initial stage timestamps.
  if (deal.stageEnteredAt && +new Date(deal.stageEnteredAt) === +new Date(deal.createdAt)) return new Date(deal.createdAt);
  return null;
}
export function measure(target: any, deals: any[], defaultCurrency: string, now = new Date()) {
  let won = 0, lost = 0, revenue = 0, pipeline = 0, weighted = 0, qualified = 0;
  let incoming = 0, incomingWon = 0;
  let invalidAmounts = 0, otherCurrency = 0, missingCloseDate = 0;
  const start = +new Date(target.startDate), end = +new Date(target.endDate);
  const isMoney = target.metric === 'revenue' || target.metric === 'pipeline_value';
  const within = (d: any) => d && +new Date(d) >= start && +new Date(d) <= end && +new Date(d) <= +now;
  const owners = new Set(target.participants.map((p: any) => `${p.ownerModel}:${p.ownerId}`));
  for (const d of deals) {
    if (!owners.has(`${d.ownerModel}:${d.ownerId}`)) continue;
    if (target.metric === 'incoming_conversion_rate') {
      if (within(d.createdAt)) {
        incoming++;
        const wonAt = d.stage === 'won' ? closeDate(d) : null;
        if (wonAt && +wonAt <= Math.min(end, +now)) incomingWon++;
        else if (d.stage === 'won' && !wonAt) missingCloseDate++;
      }
      continue;
    }
    const closed = d.stage === 'won' || d.stage === 'lost';
    const dated = closed ? closeDate(d) : d.expectedClose;
    if (closed && !dated) { missingCloseDate++; continue; }
    const inPeriod = closed ? within(dated) : dated && +new Date(dated) >= start && +new Date(dated) <= end && +new Date(d.createdAt) <= +now;
    if (!inPeriod) continue;
    if (d.stage === 'won') won++;
    if (d.stage === 'lost') lost++;
    if (!closed && ['qual', 'prop', 'neg'].includes(d.stage)) qualified++;
    if (!isMoney || d.stage === 'lost' || (closed && target.metric === 'pipeline_value')) continue;
    const money = parseMoney(d.value, defaultCurrency);
    if (!money) { invalidAmounts++; continue; }
    if (money.currency !== target.currency) { otherCurrency++; continue; }
    if (d.stage === 'won') revenue += money.amount;
    if (!closed) { pipeline += money.amount; weighted += money.amount * Math.min(100, Math.max(0, Number(d.probability) || 0)) / 100; }
  }
  const actual = ({ revenue, deals_won: won, pipeline_value: pipeline, qualified_opportunities: qualified, win_rate: rate(won, won + lost), incoming_conversion_rate: rate(incomingWon, incoming) } as any)[target.metric] || 0;
  const forecast = target.metric === 'revenue' ? revenue + weighted : null;
  const sampleSize = target.metric === 'win_rate' ? won + lost : target.metric === 'incoming_conversion_rate' ? incoming : null;
  const minimumDeals = isRateMetric(target.metric) ? target.minimumDeals || 1 : null;
  const sampleMet = sampleSize === null || sampleSize >= minimumDeals!;
  const achievement = sampleMet ? actual / target.targetValue * 100 : null;
  const elapsed = Math.max(0, Math.min(1, (+now - start) / Math.max(1, end - start)));
  return { actual, achievement, sampleSize, minimumDeals, sampleMet, remaining: sampleMet ? Math.max(0, target.targetValue - actual) : null, won, lost,
    pipeline, weightedPipeline: weighted, forecast, forecastGap: forecast === null ? null : target.targetValue - forecast,
    coverage: target.metric === 'revenue' ? pipeline / target.targetValue : null,
    state: target.status !== 'Active' ? target.status : +now < start ? 'Upcoming' : !sampleMet ? 'Insufficient Deals' : actual >= target.targetValue ? 'Achieved' : +now > end ? 'Below Target' : actual / target.targetValue < elapsed ? 'At Risk' : 'On Track',
    warnings: { invalidAmounts, otherCurrency, missingCloseDate }, calculatedAt: now.toISOString() };
}
export function validateAllocations(rows: any[], value: number) {
  const invalid = (message: string): never => { throw Object.assign(new Error(message), { status: 400 }); };
  if (!Array.isArray(rows) || rows.length > 200) invalid('Provide up to 200 allocations');
  if (rows.some(r => !r || typeof r !== 'object' || !r.ownerId || typeof r.ownerModel !== 'string')) invalid('Invalid allocation owner');
  const keys = rows.map(r => `${r.ownerModel}:${r.ownerId}`);
  if (new Set(keys).size !== keys.length) invalid('An owner can only appear once in allocations');
  if (rows.some(r => !Number.isFinite(r.value) || r.value <= 0)) invalid('Allocation values must be positive numbers');
  if (rows.reduce((s, r) => s + r.value, 0) > value + 0.000001) invalid('Allocated total cannot exceed the parent target');
}
export function safeCsv(value: unknown) {
  let text = String(value ?? '');
  if (/^[\s]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}
