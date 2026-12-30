import { CheckStatus, SCORING_POLICY_VERSION, WARNING_CREDIT } from './constants';

export interface Scorable { status: CheckStatus; weight: number; aliasOf?: string | null }

export interface ScoreSummary {
  total: number; evaluated: number; passed: number; failed: number; warnings: number;
  manualReviews: number; notApplicable: number; notChecked: number;
  passedWeight: number; evaluatedWeight: number; score: number | null; policyVersion: number;
}

/**
 * SEO score = weight earned ÷ weight evaluated × 100, over rows that were actually evaluated.
 *
 *   pass  → earns its whole weight          fail → earns nothing (still counts as evaluated)
 *   warning → earns WARNING_CREDIT of its weight (and counts as evaluated)
 *   manual review / not applicable / not checked → left out entirely (never treated as a pass)
 *   rows with aliasOf (the same fact shown under a second heading) → left out so nothing counts twice
 *
 * The counts cover every row, so they match what the checklist shows. The score is an internal quality
 * indicator, not a Google ranking score, and is only comparable between runs of the same policy version.
 */
export function computeScore(rows: Scorable[]): ScoreSummary {
  const s: ScoreSummary = {
    total: rows.length, evaluated: 0, passed: 0, failed: 0, warnings: 0, manualReviews: 0, notApplicable: 0, notChecked: 0,
    passedWeight: 0, evaluatedWeight: 0, score: null, policyVersion: SCORING_POLICY_VERSION,
  };
  for (const r of rows) {
    if (r.status === 'pass') s.passed++;
    else if (r.status === 'fail') s.failed++;
    else if (r.status === 'warning') s.warnings++;
    else if (r.status === 'manual_review') s.manualReviews++;
    else if (r.status === 'not_applicable') s.notApplicable++;
    else s.notChecked++;
    if (r.aliasOf) continue;
    if (r.status === 'pass' || r.status === 'fail' || r.status === 'warning') {
      const w = Math.max(0, r.weight);
      s.evaluated++;
      s.evaluatedWeight += w;
      if (r.status === 'pass') s.passedWeight += w;
      else if (r.status === 'warning') s.passedWeight += w * WARNING_CREDIT;
    }
  }
  s.score = s.evaluatedWeight > 0 ? Math.round((s.passedWeight / s.evaluatedWeight) * 100) : null;
  return s;
}
