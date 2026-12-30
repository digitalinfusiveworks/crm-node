/**
 * Tax engine types. Everything country-specific is DATA (TaxRule records);
 * nothing in this directory may name a country, region or tax scheme.
 */
export const TAX_ENGINE_VERSION = '2.0.1';

export const TREATMENTS = ['standard', 'reduced', 'zero_rated', 'exempt', 'outside_scope', 'reverse_charge', 'withholding'] as const;
export type Treatment = typeof TREATMENTS[number];
/** Treatments the evaluator can apply today. `withholding` is validated but refused until the ledger supports it. */
export const SUPPORTED_TREATMENTS: readonly Treatment[] = ['standard', 'reduced', 'zero_rated', 'exempt', 'outside_scope', 'reverse_charge'];
export const TAXED_TREATMENTS: readonly Treatment[] = ['standard', 'reduced'];

export const TRANSACTION_TYPES = ['b2b', 'b2c', 'b2g', 'export', 'import', 'intra_region', 'inter_region'] as const;
export type TransactionType = typeof TRANSACTION_TYPES[number];
export const CUSTOMER_STATUSES = ['registered', 'unregistered', 'consumer', 'government'] as const;
export type CustomerStatus = typeof CUSTOMER_STATUSES[number];
export const PLACE_BASES = ['seller', 'buyer', 'ship_to'] as const;
export type PlaceBasis = typeof PLACE_BASES[number];
export const COMPONENT_BASES = ['taxable', 'taxable_plus_prior'] as const;
export type ComponentBase = typeof COMPONENT_BASES[number];

export type RoundingLevel = 'line' | 'rate' | 'document';
export type RoundingMode = 'half_up' | 'half_even';
export interface RoundingPolicy { level: RoundingLevel; mode: RoundingMode }
export const DEFAULT_ROUNDING: RoundingPolicy = { level: 'line', mode: 'half_up' };

export interface TaxComponent { code: string; ratePercent: number; base: ComponentBase }

export interface TaxRule {
  id: string;
  country: string;
  regions?: string[];
  registrationId: string;
  transactionTypes?: string[];          // ALL listed types must hold for the transaction
  customerStatus?: string[];            // ANY listed status
  taxCategoryIds?: string[];            // ANY
  serviceIds?: string[];                // ANY
  placeOfSupply?: PlaceBasis;           // whose address country/region are matched against; default buyer
  amountRange?: { currency: string; minMinor?: number; maxMinor?: number };
  effectiveFrom: string;                // YYYY-MM-DD
  effectiveUntil?: string;              // exclusive
  taxType: string;
  treatment: Treatment;
  components: TaxComponent[];
  reasonCode?: string;
  invoiceWording?: string;
  legalReference?: string;
  requireBuyerTaxId?: boolean;
  priority: number;
}

export interface RegistrationFact { id: string; country?: string; region?: string; validFrom: string; validUntil?: string }
export interface Party { country: string; region?: string }
export interface ExemptionFact {
  id: string; taxTypes: string[]; countries?: string[]; reasonCode: string;
  validFrom: string; validUntil?: string; status: 'pending' | 'verified' | 'expired' | 'revoked';
}
export interface LineFact {
  id: string; quantity: number; unitPrice: number;
  discountType: 'percentage' | 'amount'; discountValue: number;
  serviceId?: string; taxCategoryId?: string;
}
export interface TaxFacts {
  date: string;                          // tax point, YYYY-MM-DD
  currency: string;
  priceBasis: 'exclusive' | 'inclusive';
  seller: Party & { registrations: RegistrationFact[] };
  buyer: Party & { status?: string; taxId?: string };
  shipTo?: Party;
  transactionTypes?: string[];           // explicit additions to the derived set
  exemptions?: ExemptionFact[];
  exemptionId?: string;                  // explicit selection; must then be valid
  rounding?: RoundingPolicy;
  lines: LineFact[];
}

export interface TraceEntry { ruleId: string; outcome: 'selected' | 'lost_on_rank' | 'rejected'; detail: string }
export interface ComponentResult { code: string; ratePercent: number; taxMinor: number; recipientTaxMinor?: number }
export interface LineDecision {
  lineId: string; ruleId: string; taxType: string; treatment: Treatment; ratePercent: number;
  reasonCode?: string; invoiceWording?: string; exemptionId?: string;
  grossMinor: number; discountMinor: number; baseMinor: number; taxMinor: number; recipientTaxMinor: number; totalMinor: number;
  components: ComponentResult[]; trace: TraceEntry[];
}
export interface TaxBucket { taxType: string; component: string; ratePercent: number; treatment: Treatment; baseMinor: number; taxMinor: number; recipientTaxMinor: number }
export interface TaxEvaluation {
  engineVersion: string; date: string; currency: string; priceBasis: 'exclusive' | 'inclusive';
  transactionTypes: string[]; rounding: RoundingPolicy;
  lines: LineDecision[];
  totals: { grossMinor: number; discountMinor: number; baseMinor: number; taxMinor: number; recipientTaxMinor: number; totalMinor: number };
  buckets: TaxBucket[];
}

export class TaxEngineError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'TaxEngineError'; }
}
