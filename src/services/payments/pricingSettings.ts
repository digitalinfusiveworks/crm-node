/**
 * The PricingSettings singleton (seat prices, seat limits, configuration TTL,
 * pricing version) — read through a 60 s cache, created with defaults on
 * first use. Only the SuperAdmin changes it (controllers/superadminBilling.ts).
 */
import PricingSettings, { IPricingSettings, ISeatPrice, ITermOffer, DEFAULT_TERM_OFFERS } from '../../models/PricingSettings';
import type { BillingCurrency } from '../../config/plans';

let cache: { at: number; doc: IPricingSettings } | null = null;
const TTL = 60_000;

export async function getPricingSettings(force = false): Promise<IPricingSettings> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.doc;
  let doc = await PricingSettings.findOne({ key: 'global' });
  if (!doc) {
    try {
      doc = await PricingSettings.create({ key: 'global', pricingVersion: nextPricingVersion('', new Date()), versionHistory: [{ version: nextPricingVersion('', new Date()), at: new Date(), actor: 'system', change: 'pricing settings created' }] });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      doc = await PricingSettings.findOne({ key: 'global' });
    }
  }
  cache = { at: Date.now(), doc: doc! };
  return doc!;
}

export function invalidatePricingSettings(): void {
  cache = null;
}

/** The current per-seat monthly price for a currency (active, newest version). */
export function activeSeatPrice(settings: Pick<IPricingSettings, 'seatPrices'> | null | undefined, currency: BillingCurrency): ISeatPrice | undefined {
  return settings?.seatPrices
    .filter((p) => p.isActive && p.currency === currency)
    .sort((a, b) => b.version - a.version)[0];
}

/**
 * Next pricing version, 'YYYY.MM.N' (UTC month). Same month → N + 1, new month → N = 1.
 * Pure — exported for tests.
 */
export function nextPricingVersion(current: string, now: Date): string {
  const prefix = `${now.getUTCFullYear()}.${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const m = /^(\d{4}\.\d{2})\.(\d+)$/.exec(current || '');
  const n = m && m[1] === prefix ? Number(m[2]) + 1 : 1;
  return `${prefix}.${n}`;
}

/**
 * Record a price change: bump pricingVersion and append to the history.
 * Optimistic — retried if two changes race. Returns the new version.
 */
export async function bumpPricingVersion(actor: string, change: string): Promise<string> {
  for (let i = 0; i < 5; i += 1) {
    const doc = await getPricingSettings(true);
    const version = nextPricingVersion(doc.pricingVersion, new Date());
    const r = await PricingSettings.updateOne(
      { key: 'global', pricingVersion: doc.pricingVersion },
      { $set: { pricingVersion: version }, $push: { versionHistory: { $each: [{ version, at: new Date(), actor, change: change.slice(0, 500) }], $slice: -500 } } }
    );
    if (r.modifiedCount === 1) { invalidatePricingSettings(); return version; }
  }
  throw new Error('Could not record the pricing version — please retry');
}

/** The offer for a billing term (discount % and badge), falling back to the sample defaults. */
export function termOfferFor(settings: Pick<IPricingSettings, 'termOffers'> | null | undefined, termMonths: number): ITermOffer {
  const list = settings?.termOffers?.length ? settings.termOffers : DEFAULT_TERM_OFFERS;
  const hit = list.find((o) => o.termMonths === termMonths);
  if (!hit) return { termMonths: termMonths as ITermOffer['termMonths'], discountPercent: 0 };
  // A plain copy: a stored offer is a Mongoose subdocument, and spreading one drops its fields.
  return { termMonths: hit.termMonths, discountPercent: hit.discountPercent || 0, ...(hit.badge ? { badge: hit.badge } : {}) };
}

/** The durations that exist (months, ascending): monthly, the built-in 1 / 2 / 3 years, and any the SuperAdmin created. */
export function definedTerms(settings: Pick<IPricingSettings, 'termOffers'> | null | undefined): number[] {
  const list = settings?.termOffers?.length ? settings.termOffers : DEFAULT_TERM_OFFERS;
  return [...new Set([...DEFAULT_TERM_OFFERS.map((o) => o.termMonths as number), ...list.map((o) => Number(o.termMonths))])].sort((a, b) => a - b);
}

/** Every term's offer in order (monthly first), for the calculator and the admin screen. */
export function allTermOffers(settings: Pick<IPricingSettings, 'termOffers'> | null | undefined): ITermOffer[] {
  return definedTerms(settings).map((t) => termOfferFor(settings, t));
}

export const DEFAULT_TRIAL_SEATS = 5; // total, the owner included

/** What a free trial gets: total seats (owner included) and the modules ticked by the SuperAdmin (undefined = all on sale). */
export type TrialCredits = { emailCredits: number; aiCredits: number; whatsappCredits: number; storageBytes: number };

export function freeTrialOf(settings: { freeTrial?: { seats?: number; modules?: string[]; credits?: Partial<TrialCredits> | null } | null } | null | undefined): { seats: number; modules?: string[]; credits?: TrialCredits } {
  const f = settings?.freeTrial;
  const seats = Number.isInteger(f?.seats) && (f!.seats as number) >= 2 ? (f!.seats as number) : DEFAULT_TRIAL_SEATS;
  const modules = Array.isArray(f?.modules) && f!.modules!.length ? [...f!.modules!] : undefined;
  const c: any = f?.credits;
  const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const credits = c && ok(c.emailCredits) && ok(c.aiCredits) && ok(c.whatsappCredits) && ok(c.storageBytes)
    ? { emailCredits: c.emailCredits, aiCredits: c.aiCredits, whatsappCredits: c.whatsappCredits, storageBytes: c.storageBytes } : undefined;
  return { seats, modules, credits };
}
