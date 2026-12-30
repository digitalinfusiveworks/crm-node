import { Types } from 'mongoose';
import CatalogService from '../../../models/CatalogService';
import Client from '../../../models/Client';
import Invoice from '../../../models/Invoice';
import User from '../../../models/User';
import { TaxEngineSettings, TaxExemption, TaxRegistration, TaxRuleModel, toEngineRule } from '../../../models/TaxEngine';
import { normalizeTaxCountry } from '../countries';
import { requiresTaxEngineSetup } from '../configuration';
import { FinanceError } from '../ledger';
import {
  DEFAULT_ROUNDING, TaxEngineError, buildSnapshot, currencyExponent, evaluateTax,
  type RegistrationFact, type RoundingPolicy, type TaxEvaluation, type TaxFacts, type TaxRule,
} from './index';

type InvoiceLike = Record<string, any>;
export type EngineSettings = {
  revision: number; enabled: boolean; priceBasis: 'exclusive' | 'inclusive';
  rounding: RoundingPolicy;
};

export const defaultEngineSettings: EngineSettings = {
  revision: 0, enabled: false, priceBasis: 'exclusive', rounding: { ...DEFAULT_ROUNDING },
};

/** Maps the pure engine's errors onto the finance module's HTTP errors. */
export function toFinanceError(error: unknown): unknown {
  if (!(error instanceof TaxEngineError)) return error;
  const status = error.code === 'TAX_RULE_INVALID' || error.code === 'TAX_INPUT_INVALID' ? 422 : 409;
  return new FinanceError(status, error.code, error.message);
}

export const engineSettingsFields = 'revision enabled priceBasis rounding -_id';

export async function getEngineSettings(workspaceId: Types.ObjectId | string): Promise<EngineSettings> {
  const doc = await TaxEngineSettings.findOne({ workspaceId }).select(engineSettingsFields).lean();
  if (!doc) return defaultEngineSettings;
  return {
    ...defaultEngineSettings, ...doc,
    rounding: { ...DEFAULT_ROUNDING, ...(doc.rounding ?? {}) } as RoundingPolicy,
  };
}

interface RuleSet { rules: TaxRule[]; registrations: RegistrationFact[]; configRevision: number }

export async function loadRuleSet(workspaceId: Types.ObjectId | string, settings: EngineSettings): Promise<RuleSet> {
  const [published, registrations] = await Promise.all([
    TaxRuleModel.find({ workspaceId, status: 'published' }).lean(),
    TaxRegistration.find({ workspaceId }).lean(),
  ]);
  return {
    configRevision: settings.revision,
    rules: published.map(toEngineRule),
    registrations: registrations.map(r => ({
      id: String(r._id), country: r.country, region: r.region || undefined,
      validFrom: r.validFrom, validUntil: r.validUntil || undefined,
    })),
  };
}

function upper(value: unknown) { return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : undefined; }

export function resolveSellerRegion(country: string, date: string, registrations: RegistrationFact[], fallback: unknown) {
  const regions = [...new Set(registrations.filter(r => (!r.country || r.country === country) && r.region
    && r.validFrom <= date && (!r.validUntil || date < r.validUntil)).map(r => r.region!.toUpperCase()))];
  return regions.length === 1 ? regions[0] : upper(fallback);
}

/** Assembles every fact the evaluator reads. The only function that mixes database reads with calculation inputs. */
export async function buildFacts(workspaceId: Types.ObjectId | string, invoice: InvoiceLike, settings: EngineSettings, set: RuleSet): Promise<TaxFacts> {
  const date = new Date(invoice.invoiceDate).toISOString().slice(0, 10);
  const [owner, client] = await Promise.all([
    User.findById(workspaceId).select('business').lean(),
    Client.findOne({ _id: invoice.clientId, workspaceId }).select('taxProfile').lean(),
  ]);
  const sellerCountry = normalizeTaxCountry(owner?.business?.country ?? '');
  const sellerRegion = resolveSellerRegion(sellerCountry, date, set.registrations, owner?.business?.state);
  const context = invoice.taxContext ?? {};
  const shipCountry = context.shipToCountry ? normalizeTaxCountry(context.shipToCountry) : '';
  const serviceIds = (invoice.items as InvoiceLike[]).map(i => i.serviceId).filter(Boolean);
  const services = serviceIds.length
    ? await CatalogService.find({ _id: { $in: serviceIds }, workspaceId }).select('taxCategoryId').lean() : [];
  const categoryByService = new Map(services.map(s => [String(s._id), s.taxCategoryId ? String(s.taxCategoryId) : undefined]));
  const claims = await TaxExemption.find({ workspaceId, clientId: invoice.clientId, status: { $in: ['pending', 'verified'] } }).lean();
  return {
    date, currency: invoice.currency || 'INR',
    priceBasis: context.priceBasis ?? settings.priceBasis,
    rounding: settings.rounding,
    seller: { country: sellerCountry, ...(sellerRegion ? { region: sellerRegion } : {}), registrations: set.registrations },
    buyer: {
      country: normalizeTaxCountry(invoice.billingCountry ?? ''),
      ...(upper(invoice.billingRegion) ? { region: upper(invoice.billingRegion) } : {}),
      ...(client?.taxProfile?.customerStatus ? { status: client.taxProfile.customerStatus } : {}),
      ...((client?.taxProfile?.taxId || invoice.gstin) ? { taxId: client?.taxProfile?.taxId || invoice.gstin } : {}),
    },
    ...(shipCountry ? { shipTo: { country: shipCountry, ...(upper(context.shipToRegion) ? { region: upper(context.shipToRegion) } : {}) } } : {}),
    ...(context.transactionType ? { transactionTypes: [context.transactionType] } : {}),
    ...(context.exemptionId ? { exemptionId: context.exemptionId } : {}),
    exemptions: claims.map(c => ({
      id: String(c._id), taxTypes: c.taxTypes, countries: c.countries ?? undefined, reasonCode: c.reasonCode,
      validFrom: c.validFrom, validUntil: c.validUntil || undefined, status: c.status as 'pending' | 'verified',
    })),
    lines: (invoice.items as InvoiceLike[]).map((item, index) => ({
      id: String(item._id ?? index), quantity: item.quantity, unitPrice: item.unitPrice,
      discountType: item.discountType ?? 'percentage', discountValue: item.discountValue ?? 0,
      ...(item.serviceId ? { serviceId: String(item.serviceId) } : {}),
      ...(item.serviceId && categoryByService.get(String(item.serviceId)) ? { taxCategoryId: categoryByService.get(String(item.serviceId)) } : {}),
    })),
  };
}

/** Maps an evaluation back onto the invoice's decimal fields. */
export function evaluationToInvoiceFields(invoice: InvoiceLike, evaluation: TaxEvaluation) {
  const factor = 10 ** currencyExponent(evaluation.currency);
  const money = (minor: number) => minor / factor;
  const items = (invoice.items as InvoiceLike[]).map((item, index) => {
    const d = evaluation.lines[index];
    return {
      ...item, taxRatePercent: d.ratePercent, grossAmount: money(d.grossMinor), discountAmount: money(d.discountMinor),
      taxableAmount: money(d.baseMinor), taxAmount: money(d.taxMinor), lineTotal: money(d.totalMinor),
    };
  });
  const t = evaluation.totals;
  return {
    items,
    totals: {
      subtotal: money(t.grossMinor), totalDiscount: money(t.discountMinor), taxableAmount: money(t.baseMinor),
      totalTax: money(t.taxMinor), grandTotal: money(t.totalMinor),
    },
  };
}

export interface TaxPreview { digest: string; snapshot: Record<string, any>; items: any[]; totals: ReturnType<typeof evaluationToInvoiceFields>['totals'] }

function invoiceTaxRules(rules: TaxRule[], taxType?: string) {
  if (!taxType) return rules;
  const selected = rules.filter(rule => rule.taxType === taxType);
  if (!selected.length) {
    throw new FinanceError(409, 'TAX_TYPE_UNAVAILABLE', 'Choose a tax type with published rules for this invoice.');
  }
  return selected;
}

export async function invoiceTaxOptions(workspaceId: Types.ObjectId | string, invoice: InvoiceLike) {
  const settings = await getEngineSettings(workspaceId);
  if (!settings.enabled) return { enabled: false, options: [], totals: null, problem: null };

  const set = await loadRuleSet(workspaceId, settings);
  const facts = await buildFacts(workspaceId, invoice, settings, set);
  const groups = new Map<string, TaxRule[]>();
  for (const rule of set.rules) {
    const group = groups.get(rule.taxType) ?? [];
    group.push(rule);
    groups.set(rule.taxType, group);
  }

  const options: Array<{
    taxType: string; totalTax: number | null; recipientTax?: number; requiresBuyerTaxId?: boolean;
  }> = [];
  for (const [taxType, rules] of groups) {
    try {
      const { totals, currency } = evaluateTax(rules, facts);
      const factor = 10 ** currencyExponent(currency);
      options.push({
        taxType, totalTax: totals.taxMinor / factor,
        ...(totals.recipientTaxMinor > 0 ? { recipientTax: totals.recipientTaxMinor / factor } : {}),
      });
    } catch (error) {
      if (!(error instanceof TaxEngineError)) throw error;
      // The rule otherwise matches. Keep it selectable so the user can see the missing field.
      if (error.code === 'TAX_BUYER_ID_REQUIRED') {
        options.push({ taxType, totalTax: null, requiresBuyerTaxId: true });
      }
    }
  }
  options.sort((a, b) => a.taxType.localeCompare(b.taxType));

  try {
    const rules = invoiceTaxRules(set.rules, invoice.taxContext?.taxType);
    const evaluation = evaluateTax(rules, facts);
    const totals = invoice.taxContext?.taxType ? evaluationToInvoiceFields(invoice, evaluation).totals : null;
    return { enabled: true, options, totals, problem: null };
  } catch (error) {
    if (!(error instanceof TaxEngineError || error instanceof FinanceError)) throw error;
    const message = error.code === 'TAX_RULE_UNRESOLVED' && !invoice.taxContext?.taxType && options.length > 1
      ? 'Choose an applicable tax type for this invoice.'
      : error.message;
    return { enabled: true, options, totals: null, problem: { code: error.code, message } };
  }
}

async function previewWithEngine(workspaceId: Types.ObjectId | string, invoice: InvoiceLike, settings: EngineSettings): Promise<TaxPreview> {
  const set = await loadRuleSet(workspaceId, settings);
  const facts = await buildFacts(workspaceId, invoice, settings, set);
  const rules = invoiceTaxRules(set.rules, invoice.taxContext?.taxType);
  const evaluation = evaluateTax(rules, facts);
  const snapshot = buildSnapshot(rules, facts, evaluation, set.configRevision, { invoiceId: String(invoice._id), version: invoice.__v ?? 0 });
  const mapped = evaluationToInvoiceFields(invoice, evaluation);
  return { digest: snapshot.digest, snapshot: snapshot as unknown as Record<string, any>, ...mapped };
}

/** Calculates managed tax for invoice previews and issue using the published rules. */
export async function previewInvoiceTax(workspaceId: Types.ObjectId | string, invoice: InvoiceLike): Promise<TaxPreview | null> {
  if (invoice.taxContext?.taxMode === 'none' || invoice.taxContext?.taxMode === 'manual') return null;
  const settings = await getEngineSettings(workspaceId);
  try {
    if (settings.enabled) return await previewWithEngine(workspaceId, invoice, settings);
    if (invoice.taxContext?.taxType) {
      throw new FinanceError(409, 'TAX_ENGINE_DISABLED', 'Enable the tax engine or clear the selected tax type before saving or issuing this invoice.');
    }
    if (await requiresTaxEngineSetup(workspaceId)) {
      throw new FinanceError(409, 'TAX_ENGINE_SETUP_REQUIRED', 'Publish the applicable rules and enable the tax engine in Tax Management before previewing or issuing this invoice.');
    }
    return null;
  } catch (error) {
    throw toFinanceError(error);
  }
}
