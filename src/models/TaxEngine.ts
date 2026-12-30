import mongoose, { Schema, Types } from 'mongoose';
import { CUSTOMER_STATUSES, PLACE_BASES, TRANSACTION_TYPES, TREATMENTS, type TaxRule } from '../services/finance/tax';

const objectId = Schema.Types.ObjectId;
const actor = new Schema({
  id: { type: objectId, required: true },
  model: { type: String, enum: ['User', 'TeamMember'], required: true },
  name: String,
}, { _id: false });

const component = new Schema({
  code: { type: String, required: true },
  ratePercent: { type: Number, required: true, min: 0, max: 100 },
  base: { type: String, enum: ['taxable', 'taxable_plus_prior'], default: 'taxable' },
}, { _id: false });

// ─── Tax types, categories ──────────────────────────────────────────────────
export const TaxType = mongoose.model('TaxType', new Schema({
  workspaceId: { type: objectId, required: true },
  code: { type: String, required: true },
  label: { type: String, required: true, trim: true },
  kind: { type: String, enum: ['consumption', 'withholding', 'other'], default: 'consumption' },
  createdBy: actor,
}, { timestamps: true }).index({ workspaceId: 1, code: 1 }, { unique: true }));

export const TaxCategory = mongoose.model('TaxCategory', new Schema({
  workspaceId: { type: objectId, required: true },
  code: { type: String, required: true },
  label: { type: String, required: true, trim: true },
  description: { type: String, trim: true },
  createdBy: actor,
}, { timestamps: true }).index({ workspaceId: 1, code: 1 }, { unique: true }));

// ─── Registrations ──────────────────────────────────────────────────────────
export const TaxRegistration = mongoose.model('TaxRegistration', new Schema({
  workspaceId: { type: objectId, required: true, index: true },
  country: { type: String, required: true },
  region: String,
  taxType: { type: String, required: true },
  number: { type: String, required: true, trim: true },
  label: { type: String, trim: true },
  validFrom: { type: String, required: true },
  validUntil: String,
  // Stored now so owners can record it; the effect on postings ships with credit notes and reporting.
  accountingBasis: { type: String, enum: ['invoice', 'payment'], default: 'invoice' },
  returnFrequency: { type: String, enum: ['', 'monthly', 'quarterly', 'half_yearly', 'annual'], default: '' },
  createdBy: actor,
  updatedBy: actor,
}, { timestamps: true }));

// ─── Rules ──────────────────────────────────────────────────────────────────
const ruleSchema = new Schema({
  workspaceId: { type: objectId, required: true },
  status: { type: String, enum: ['draft', 'published', 'retired'], default: 'draft' },
  country: { type: String, required: true },
  regions: { type: [String], default: undefined },
  registrationId: { type: String, required: true },
  transactionTypes: { type: [String], enum: TRANSACTION_TYPES, default: undefined },
  customerStatus: { type: [String], enum: CUSTOMER_STATUSES, default: undefined },
  taxCategoryIds: { type: [String], default: undefined },
  serviceIds: { type: [String], default: undefined },
  placeOfSupply: { type: String, enum: PLACE_BASES },
  amountRange: new Schema({ currency: String, minMinor: Number, maxMinor: Number }, { _id: false }),
  effectiveFrom: { type: String, required: true },
  effectiveUntil: String,
  taxType: { type: String, required: true },
  treatment: { type: String, enum: TREATMENTS, required: true },
  components: { type: [component], default: [] },
  reasonCode: String,
  invoiceWording: String,
  legalReference: String,
  requireBuyerTaxId: Boolean,
  priority: { type: Number, default: 0 },
  verification: {
    state: { type: String, enum: ['unverified', 'reviewed'], default: 'unverified' },
    reviewedBy: actor,
    reviewedAt: Date,
    note: String,
  },
  source: { packId: String, packVersion: String },
  version: { type: Number, default: 1 },
  publishedAt: Date,
  retiredAt: Date,
  createdBy: actor,
  updatedBy: actor,
}, { timestamps: true });
ruleSchema.index({ workspaceId: 1, status: 1, country: 1 });
export const TaxRuleModel = mongoose.model('TaxRule', ruleSchema);

/** Converts a stored rule into the plain shape the pure evaluator reads. */
export function toEngineRule(doc: Record<string, any>): TaxRule {
  const { _id, workspaceId: _w, status: _s, verification: _v, source: _src, version: _ver, publishedAt: _p, retiredAt: _r,
    createdBy: _c, updatedBy: _u, createdAt: _ca, updatedAt: _ua, __v: _vv, ...rest } = doc;
  const rule: Record<string, unknown> = { ...rest, id: String(_id) };
  for (const key of Object.keys(rule)) if (rule[key] === null || rule[key] === undefined) delete rule[key];
  if (rule.amountRange && Object.keys(rule.amountRange as object).every(k => (rule.amountRange as any)[k] == null)) delete rule.amountRange;
  rule.components = (doc.components ?? []).map((c: any) => ({ code: c.code, ratePercent: c.ratePercent, base: c.base }));
  return rule as unknown as TaxRule;
}

// ─── Exemption certificates ─────────────────────────────────────────────────
export const TaxExemption = mongoose.model('TaxExemption', new Schema({
  workspaceId: { type: objectId, required: true },
  clientId: { type: objectId, required: true },
  taxTypes: { type: [String], required: true },
  countries: { type: [String], default: undefined },
  reasonCode: { type: String, required: true },
  certificateNumber: { type: String, trim: true },
  issuer: { type: String, trim: true },
  validFrom: { type: String, required: true },
  validUntil: String,
  evidenceFileId: { type: objectId },
  notes: String,
  status: { type: String, enum: ['pending', 'verified', 'revoked'], default: 'pending' },
  verifiedBy: actor, verifiedAt: Date,
  revokedBy: actor, revokedAt: Date, revokedReason: String,
  createdBy: actor,
}, { timestamps: true }).index({ workspaceId: 1, clientId: 1, status: 1 }));

// ─── Workspace engine settings ──────────────────────────────────────────────
export const TaxEngineSettings = mongoose.model('TaxEngineSettings', new Schema({
  workspaceId: { type: objectId, required: true, unique: true },
  revision: { type: Number, default: 0 },
  enabled: { type: Boolean, default: false },
  priceBasis: { type: String, enum: ['exclusive', 'inclusive'], default: 'exclusive' },
  rounding: {
    level: { type: String, enum: ['line', 'rate', 'document'], default: 'line' },
    mode: { type: String, enum: ['half_up', 'half_even'], default: 'half_up' },
  },
  versions: [{
    _id: false, revision: Number, actor: objectId, at: Date,
    enabled: Boolean, priceBasis: String, rounding: { level: String, mode: String },
  }],
}, { timestamps: true }));

export type TaxActor = { id: Types.ObjectId; model: 'User' | 'TeamMember'; name?: string };
