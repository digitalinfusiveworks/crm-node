import { Request, Response } from 'express';
import AddOnPricing, { IAddOnDiscount } from '../models/AddOnPricing';
import { ADDON_DEFS, ADDON_RESOURCES, cleanTerms, isAddOnResource, isMeteredAddOn } from '../config/addOns';
import { getPricingSettings, definedTerms } from '../services/payments/pricingSettings';
import { BILLING_CURRENCIES, BillingCurrency } from '../config/plans';
import { demoPaymentsEnabled } from '../config/payments';
import { getAddOnPricing, invalidateAddOnPricing, resolveAddOn } from '../services/payments/addOnPricing';
import { audit, superadminActor } from '../services/payments/billingSupport';
import { sendBillingError } from './billing';

const actor = (req: Request) => superadminActor((req as any).userId);

const view = (r: ReturnType<typeof resolveAddOn>, allTerms: number[]) => ({
  resource: r.def.resource,
  label: r.def.label,
  description: r.def.description,
  unitNoun: r.def.unitNoun,
  unitSingular: r.def.unitSingular,
  carriesOver: false, // retired: credits end with the duration bought
  allowedTerms: r.allowedTerms,
  allTerms,
  defaults: { minQty: r.def.defaultMin, maxQty: r.def.defaultMax, stepQty: r.def.defaultStep },
  isActive: r.isActive,
  gstApplicable: r.gstApplicable,
  minQty: r.minQty,
  maxQty: r.maxQty,
  stepQty: r.stepQty,
  unitPrices: Object.fromEntries(BILLING_CURRENCIES.map((c) => [c, r.unitPrices[c] ?? null])),
  discounts: r.discounts,
});

// GET /api/superadmin/billing/addon-pricing
export async function saListAddOnPricing(_req: Request, res: Response): Promise<void> {
  try {
    const [all, settings] = await Promise.all([getAddOnPricing(true), getPricingSettings()]);
    const terms = definedTerms(settings);
    res.json({ demoPayments: demoPaymentsEnabled(), terms, resources: ADDON_RESOURCES.map((k) => view(all.get(k)!, terms)) });
  } catch (err) { sendBillingError(res, err, 'sa/addon-pricing'); }
}

const posInt = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) >= 1 ? Number(v) : null);

/** The price of one unit in major units: more than zero, at most 4 decimals. */
export function cleanUnitPrice(raw: unknown): { price: number } | { error: string } {
  const n = Number(raw);
  if (raw === '' || raw === null || raw === undefined || !Number.isFinite(n) || n <= 0) return { error: 'The price of one must be more than zero' };
  if (n > 1_000_000) return { error: 'That price is too high' };
  if (Math.round(n * 10000) / 10000 !== n) return { error: 'Use at most 4 decimal places' };
  return { price: n };
}

/** Quantity ranges with a discount %: whole numbers, ascending, no overlap (a shared boundary is fine), only the last range open-ended. */
export function cleanDiscounts(raw: unknown): { discounts: IAddOnDiscount[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: 'Discount ranges must be a list' };
  if (raw.length > 12) return { error: 'Use 12 discount ranges at most' };
  const out: IAddOnDiscount[] = [];
  for (const d of raw) {
    const fromQty = Number(d?.fromQty);
    const percent = Number(d?.percent);
    const toRaw = d?.toQty;
    const toQty = toRaw === null || toRaw === undefined || toRaw === '' ? null : Number(toRaw);
    if (!Number.isInteger(fromQty) || fromQty < 1) return { error: '“From” must be a whole number, 1 or more' };
    if (toQty !== null && (!Number.isInteger(toQty) || toQty < fromQty)) return { error: '“To” must be a whole number, not below “From”' };
    if (!Number.isFinite(percent) || percent < 0 || percent > 95) return { error: 'Discount must be between 0 and 95 %' };
    if (Math.round(percent * 100) / 100 !== percent) return { error: 'Use at most 2 decimal places for the discount' };
    out.push({ fromQty, toQty, percent });
  }
  out.sort((a, b) => a.fromQty - b.fromQty);
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1];
    if (prev.toQty == null) return { error: 'Only the last range can be left open-ended' };
    if (out[i].fromQty < prev.toQty) return { error: `The ranges ${prev.fromQty}–${prev.toQty} and ${out[i].fromQty}–${out[i].toQty ?? '∞'} overlap` };
  }
  return { discounts: out };
}

// PUT /api/superadmin/billing/addon-pricing/:resource
export async function saUpdateAddOnPricing(req: Request, res: Response): Promise<void> {
  try {
    const resource = String(req.params.resource);
    if (!isAddOnResource(resource)) { res.status(404).json({ message: 'Unknown add-on resource' }); return; }
    const b = req.body || {};
    const def = ADDON_DEFS[resource];
    const row = (await AddOnPricing.findOne({ resource })) || new AddOnPricing({ resource, isActive: false });
    const before = row.toObject();
    const bad = (message: string) => { res.status(400).json({ code: 'INVALID_INPUT', message }); };

    const minQty = b.minQty !== undefined ? posInt(b.minQty) : (row.minQty || def.defaultMin);
    const maxQty = b.maxQty !== undefined ? posInt(b.maxQty) : (row.maxQty || def.defaultMax);
    const stepQty = b.stepQty !== undefined ? posInt(b.stepQty) : (row.stepQty || def.defaultStep);
    if (!minQty || !maxQty || !stepQty) { bad('Minimum, maximum and step must be whole numbers above zero'); return; }
    if (minQty > maxQty) { bad('The minimum can’t be above the maximum'); return; }
    if ((maxQty - minQty) % stepQty !== 0) { bad('The maximum must be reachable from the minimum in whole steps'); return; }
    row.minQty = minQty; row.maxQty = maxQty; row.stepQty = stepQty;

    if (b.gstApplicable !== undefined) row.gstApplicable = !!b.gstApplicable;
    if (b.allowedTerms !== undefined) {
      const terms = cleanTerms(b.allowedTerms);
      const exist = definedTerms(await getPricingSettings());
      if (!terms) { bad('Choose at least one duration'); return; }
      if (terms.some((t) => !exist.includes(t))) { bad('One of those durations doesn’t exist. Create it in Billing terms first.'); return; }
      row.allowedTerms = terms;
      row.markModified('allowedTerms');
    }

    if (b.unitPrices !== undefined) {
      if (!b.unitPrices || typeof b.unitPrices !== 'object' || Array.isArray(b.unitPrices)) { bad('unitPrices must be { INR?: number, USD?: number }'); return; }
      const next = (row.unitPrices || []).filter((p) => b.unitPrices[p.currency] === undefined);
      for (const cur of Object.keys(b.unitPrices)) {
        if (!(BILLING_CURRENCIES as readonly string[]).includes(cur)) { bad(`Unknown currency ${cur}`); return; }
        const v = b.unitPrices[cur];
        if (v === null || v === '') continue; // cleared: not on sale in that currency
        const cleaned = cleanUnitPrice(v);
        if ('error' in cleaned) { bad(`${cur}: ${cleaned.error}`); return; }
        next.push({ currency: cur as BillingCurrency, unitPrice: cleaned.price });
      }
      row.unitPrices = next as any;
      row.markModified('unitPrices');
      // Once the new shape is saved the old volume tiers are no longer read.
      (row as any).prices = undefined;
    }

    if (b.discounts !== undefined) {
      const cleaned = cleanDiscounts(b.discounts);
      if ('error' in cleaned) { bad(cleaned.error); return; }
      row.discounts = cleaned.discounts as any;
      row.markModified('discounts');
    }

    if (b.isActive !== undefined) {
      const on = !!b.isActive;
      if (on && !isMeteredAddOn(resource)) {
        res.status(422).json({ code: 'NOT_METERED', message: 'This add-on stays off until its usage is metered — customers would pay for an allowance the product does not count yet' }); return;
      }
      const resolved = resolveAddOn(def, row.toObject() as any);
      if (on && !Object.keys(resolved.unitPrices).length) {
        res.status(422).json({ code: 'PRICE_REQUIRED', message: 'Set the price of one in at least one currency before putting this add-on on sale' }); return;
      }
      row.isActive = on;
    }
    row.updatedBy = actor(req);
    await row.save();
    invalidateAddOnPricing();
    await audit({ actor: actor(req), action: 'addon_pricing.updated', targetType: 'AddOnPricing', targetId: resource, before, after: row.toObject() });
    const terms = definedTerms(await getPricingSettings());
    res.json({ resource: view(resolveAddOn(def, row.toObject() as any, terms), terms) });
  } catch (err) { sendBillingError(res, err, 'sa/addon-pricing-update'); }
}
