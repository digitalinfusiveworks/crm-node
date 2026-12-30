import type { TaxRule } from './types';

/**
 * Specificity weights. A condition the rule sets adds its weight, so a rule that
 * names a customer status or transaction type outranks one that only names a
 * region, which outranks one that names nothing. Ties are broken by `priority`;
 * a tie that survives that is a configuration error and blocks issuing.
 */
export const RANK_WEIGHTS = {
  customerStatus: 32,
  transactionType: 16,   // per listed type
  serviceIds: 8,
  taxCategoryIds: 4,
  regions: 2,
  amountRange: 1,
} as const;

export function rankOf(rule: TaxRule): number {
  return (rule.customerStatus?.length ? RANK_WEIGHTS.customerStatus : 0)
    + (rule.transactionTypes?.length ?? 0) * RANK_WEIGHTS.transactionType
    + (rule.serviceIds?.length ? RANK_WEIGHTS.serviceIds : 0)
    + (rule.taxCategoryIds?.length ? RANK_WEIGHTS.taxCategoryIds : 0)
    + (rule.regions?.length ? RANK_WEIGHTS.regions : 0)
    + (rule.amountRange ? RANK_WEIGHTS.amountRange : 0);
}
