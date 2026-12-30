/**
 * Usage add-ons (top-ups): extra emails, AI credits, storage or WhatsApp credits bought on top of
 * a running plan, in any amount the customer chooses (slider or typed number).
 *
 * What lives here is code: which resources exist, their wording and the default limits of the
 * slider. What the SuperAdmin owns (models/AddOnPricing.ts, edited in the admin console) is
 * whether a resource is on sale, its min / max / step, the price of ONE unit per currency (one email,
 * one AI credit, one GB, one WhatsApp credit), quantity ranges with a discount % each, and whether GST
 * is added on top.
 * The browser only names a resource and a quantity; the price is always worked out on the server.
 */

/**
 * Billing durations (in months). Monthly (1) always exists; 12 / 24 / 36 (1, 2, 3 years) are there from the start, and the SuperAdmin
 * can create more (6 months, 18 months …) in the Billing terms tab. The list of durations that exist lives in PricingSettings.termOffers.
 * Per add-on and per module the SuperAdmin then ticks which of them it is sold for; an unset list means all that exist.
 */
export const BILLING_TERMS = [1, 12, 24, 36] as const;
export type BillingTermMonths = number;
export const MAX_TERM_MONTHS = 120;

/** A SuperAdmin choice of durations: a non-empty list of whole months (1–120), ascending and without repeats. null = not a valid choice. */
export function cleanTerms(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > 40) return null;
  const nums = raw.map((x) => Number(x));
  if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > MAX_TERM_MONTHS)) return null;
  return [...new Set(nums)].sort((a, b) => a - b);
}

/**
 * The durations on offer: what is stored, limited to the durations that exist (`defined`, default the three built-in ones plus monthly).
 * Nothing stored, or nothing left after limiting = every duration that exists.
 */
export function termsOrAll(stored: unknown, defined: readonly number[] = BILLING_TERMS): number[] {
  const wanted = cleanTerms(stored);
  const hit = wanted ? wanted.filter((t) => defined.includes(t)) : [];
  return hit.length ? hit : [...defined];
}

export const ADDON_RESOURCES = ['emailCredits', 'aiCredits', 'storageBytes', 'whatsappCredits'] as const;
export type AddOnResource = typeof ADDON_RESOURCES[number];

export function isAddOnResource(v: unknown): v is AddOnResource {
  return typeof v === 'string' && (ADDON_RESOURCES as readonly string[]).includes(v);
}

const GB = 1024 ** 3;

export interface AddOnDef {
  resource: AddOnResource;
  label: string;                // card title
  description: string;
  /** Noun used after the number: "5,000 emails", "10 GB". */
  unitNoun: string;
  /** What one unit is called: "email", "AI credit", "GB", "WhatsApp credit". The SuperAdmin prices ONE of these. */
  unitSingular: string;
  /** Slider defaults until the SuperAdmin changes them (quantity in the display unit: a count, or GB). */
  defaultMin: number;
  defaultMax: number;
  defaultStep: number;
  presets: number[];            // quick-pick stops under the slider
  /** Bytes per quantity unit (storage is entered in GB, stored in bytes); 1 for plain counts. */
  bytesPerUnit: number;
  /** Default only; the SuperAdmin can override it for emails. false = the pack runs for the months bought and unused credits expire; true = credits carry over until used (sold one month at a time). */
  carriesOver: boolean;
}

export const ADDON_DEFS: Record<AddOnResource, AddOnDef> = {
  emailCredits: {
    resource: 'emailCredits', label: 'Emails', description: 'Send more email campaigns and notifications.',
    unitNoun: 'emails', unitSingular: 'email',
    defaultMin: 5000, defaultMax: 1_000_000, defaultStep: 1000, presets: [5000, 10_000, 20_000, 50_000, 100_000, 500_000, 1_000_000],
    bytesPerUnit: 1, carriesOver: false,
  },
  aiCredits: {
    resource: 'aiCredits', label: 'AI credits', description: 'More AI drafts, summaries and suggestions.',
    unitNoun: 'AI credits', unitSingular: 'AI credit',
    defaultMin: 1000, defaultMax: 500_000, defaultStep: 1000, presets: [1000, 5000, 10_000, 25_000, 50_000, 100_000, 500_000],
    bytesPerUnit: 1, carriesOver: false,
  },
  storageBytes: {
    resource: 'storageBytes', label: 'Storage', description: 'More room for files, documents and attachments.',
    unitNoun: 'GB', unitSingular: 'GB',
    defaultMin: 1, defaultMax: 1000, defaultStep: 1, presets: [1, 5, 10, 50, 100, 500, 1000],
    bytesPerUnit: GB, carriesOver: false,
  },
  whatsappCredits: {
    resource: 'whatsappCredits', label: 'WhatsApp', description: 'More WhatsApp messages to customers and leads.',
    unitNoun: 'WhatsApp credits', unitSingular: 'WhatsApp credit',
    defaultMin: 1000, defaultMax: 500_000, defaultStep: 1000, presets: [1000, 5000, 10_000, 25_000, 50_000, 100_000, 500_000],
    bytesPerUnit: 1, carriesOver: false,
  },
};

/**
 * Resources whose use is actually metered and refused at zero balance (F12). AI and WhatsApp credits are metered by
 * services/usageCreditService.ts (reserve / consume / release with a ledger) around every AI call and WhatsApp send, so a
 * customer only pays for an allowance the product counts. Add a resource here ONLY together with its metering.
 */
export const METERED_ADDON_RESOURCES: readonly AddOnResource[] = ['emailCredits', 'storageBytes', 'aiCredits', 'whatsappCredits'];

export function isMeteredAddOn(resource: AddOnResource): boolean {
  return METERED_ADDON_RESOURCES.includes(resource);
}
