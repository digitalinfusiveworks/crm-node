/** Display-only hiring summary. Workflow states remain authoritative. */
export type HiringLabel = 'New' | 'Screening' | 'Interview' | 'Selected' | 'Offer' | 'In process' | 'On hold' | 'Hired' | 'Closed';
type ApplicationState = {stage?: string; status?: string; count?: number; hiredAt?: Date | string | null};
export function hiringLabel(row: ApplicationState): HiringLabel {
  if (row.status === 'HIRED' || row.stage === 'HIRED') return 'Hired';
  if (['REJECTED', 'WITHDRAWN'].includes(row.status || '')) return 'Closed';
  if (row.status === 'ON_HOLD') return 'On hold';
  if (['OFFER', 'OFFER_ACCEPTED'].includes(row.stage || '')) return 'Offer';
  if (row.stage === 'SELECTED') return 'Selected';
  if ((row.stage || '').includes('INTERVIEW')) return 'Interview';
  if (['SCREENING', 'SHORTLISTED'].includes(row.stage || '')) return 'Screening';
  if (!row.stage || row.stage === 'APPLIED') return 'New';
  return 'In process';
}
export function summarizeHiring(rows: ApplicationState[]) {
  const labels = new Set(rows.map(hiringLabel));
  const priority: HiringLabel[] = ['Hired', 'Offer', 'Selected', 'Interview', 'Screening', 'In process', 'On hold', 'New', 'Closed'];
  const label = priority.find(value => labels.has(value)) || null;
  const dates = rows.filter(r => hiringLabel(r) === 'Hired' && r.hiredAt).map(r => new Date(r.hiredAt!)).filter(d => Number.isFinite(+d));
  return {label, applicationCount: rows.reduce((n, r) => n + (r.count ?? 1), 0), hiredAt: dates.length ? new Date(Math.max(...dates.map(Number))) : null};
}
