# KeywordsFly CRM — Billing Guide (A to Z)

How a customer buys a plan, how the price is calculated, how add-ons, coupons, GST, trials, auto-pay, upgrades, cancellations, refunds and invoices work — with every parameter and a worked example.

> **Source of truth:** this guide was written from the code in `CRM-backend` (`src/config/plans.ts`, `addOns.ts`, `billingModules.ts`, `payments.ts`, `src/services/payments/*`, `src/routes/billing.ts`, `pricingPublic.ts`, `superadminBilling.ts`) plus the `crm-front` and `crm-admin` screens.
>
> **About the example prices:** the code seeds **no prices**. The SuperAdmin sets every price in the admin console, and until then only the free `Base` tier is on sale. All rupee figures below use **SAMPLE prices** (listed in section 2.3) so the maths is easy to follow. Every number was computed by running the app's real pricing functions (`pricing.ts`, `tax.ts`, `proration.ts`) with those sample prices.
>
> **Revision, 4 Dec 2026:** updated for the fixes F01–F17 in `billing-fault-fixes.md`; changed sections are marked **(F..)**. The old guide's
> Examples C, D, E and F were re-run against the current code and still match to the paisa (`tests/billingOldGuideExamples.test.ts`). The F17
> note that "Example C gives ₹1,27,338.05" compared the coupon example with Example D's no-coupon 12-month total; Example C is ₹1,14,604.24.
> The add-on table in 12.5 changed because add-on discounts are now graduated (F09).
>
> **Money format:** the API always uses **minor units** (paise / cents). `49900` = ₹499.00. All catalogue prices are **GST-exclusive**.

---

## Table of contents

1. [The big picture](#1-the-big-picture)
2. [The price formula](#2-the-price-formula)
3. [Building blocks and their parameters](#3-building-blocks-and-their-parameters)
4. [Billing types: monthly vs prepaid](#4-billing-types-monthly-vs-prepaid)
5. [Coupons](#5-coupons)
6. [GST and currency](#6-gst-and-currency)
7. [Worked examples (full quotes)](#7-worked-examples-full-quotes)
8. [The customer journey, step by step](#8-the-customer-journey-step-by-step)
9. [Free trials](#9-free-trials)
10. [Monthly auto-pay engine (mandates)](#10-monthly-auto-pay-engine-mandates)
11. [Changing a plan: upgrades, downgrades, proration](#11-changing-a-plan-upgrades-downgrades-proration)
11b. [Extra purchases and the common pool](#11b-extra-purchases-and-the-common-pool)
12. [Usage add-ons (top-ups)](#12-usage-add-ons-top-ups)
13. [What a workspace can use (entitlements and gating)](#13-what-a-workspace-can-use-entitlements-and-gating)
14. [Failed payments, grace period, expiry](#14-failed-payments-grace-period-expiry)
15. [Cancel, reactivate, refund](#15-cancel-reactivate-refund)
16. [Invoices and credit notes](#16-invoices-and-credit-notes)
17. [Payment gateways and demo mode](#17-payment-gateways-and-demo-mode)
18. [SuperAdmin: how prices are managed](#18-superadmin-how-prices-are-managed)
19. [Scheduled jobs](#19-scheduled-jobs)
20. [API reference](#20-api-reference)
21. [Configuration (environment variables)](#21-configuration-environment-variables)
22. [Error codes](#22-error-codes)
23. [Things to know / watch out for](#23-things-to-know--watch-out-for)

---

## 1. The big picture

A paid plan is built from **three blocks**, not picked from fixed packages:

| Block | What it is | Priced as |
|---|---|---|
| **Seats** | How many people can use the workspace: the paid seats you buy **plus one permanent free owner seat** | paid seats × price per seat, per month (the owner seat is never charged) |
| **Modules** | Which product areas are unlocked (CRM, Marketing, Projects, HRMS, Finance, Support) | flat monthly price **per module**, per workspace. At least one is required |
| **Usage tier** | How much AI credit / email credit / storage / WhatsApp credit comes with the plan (`base`, `starter`, `growth`, `business`) | flat monthly price per workspace. **`base` is ₹0 and always included** |

Then the customer chooses **how to pay**:

- **Monthly (recurring)**: auto-debit every month through a saved mandate (our own billing engine). Usually starts with a free trial.
- **Prepaid**: pay once for **12, 24 or 36 months**. No trial, no auto-renew, usually cheaper.

On top of a running plan the customer can buy **usage add-ons** (extra emails, AI credits, storage, WhatsApp credits) in any quantity.

Other plans that exist:

| Plan | What it is |
|---|---|
| **Free Forever** (`free`) | No purchase needed. 1 seat, 500 MB storage, 500 emails, 500 AI credits, 500 WhatsApp credits, 1 project, 100 active tasks, 10 deal pipelines, 1 form per type. Paid-only features (quotations, invoicing, payroll, import/export…) are locked. |
| **Enterprise** (`enterprise`) | Not for sale (`isPublic: false`). Custom limits per customer set by the SuperAdmin (`Subscription.customLimits`). Reached through "Talk to sales". |

---

## 2. The price formula

### 2.1 Step by step

```
monthlySubtotal = (seats × seatPrice) + Σ(modulePrice of each module) + tierPrice
                  (all GST-exclusive; Base tier = 0)

termMonths      = 1 (monthly)  |  12 | 24 | 36 (prepaid)
gross           = monthlySubtotal × termMonths
discount        = coupon applied to gross            (one coupon, once, on the total)
taxable         = gross − discount
GST             = 18% of taxable   (Indian buyer)   |   0 (buyer outside India)
TOTAL           = taxable + GST
```

### 2.2 Offer discounts (applied to each price BEFORE the formula above)

The SuperAdmin can put **discounts** on individual prices. They stack **multiplicatively**, rounded once:

```
offerPrice = round( listPrice × (1 − itemDiscount%) × (1 − termDiscount%) )
```

| Discount | Where it is set | Range |
|---|---|---|
| **Item discount** on the seat price | `PricingSettings.seatDiscountPercent` | 0–95 % |
| **Item discount** on a module | `BillingModule.discountPercent` | 0–95 % |
| **Item discount** on a usage tier | `Plan.discountPercent` | 0–95 % |
| **Term discount** (per billing term) | `PricingSettings.termOffers[]` — one entry each for 1, 12, 24, 36 months, with optional badge (≤ 24 chars, e.g. "Most popular") | 0–95 % |

By default every discount is **0 %** (existing prices never change by themselves). Default badges: 12 months = "Most popular", 36 months = "Best value".

> Example: CRM list ₹999.00 with a 10 % item discount on a 12-month term that has a 10 % term discount → `round(99900 × 0.9 × 0.9)` = **80919** = ₹809.19 per month.

**Maximum combined discount (F17).** SuperAdmin → Pricing → Terms → "Maximum combined discount (%)" (`PricingSettings.maxCombinedDiscountPercent`,
1–100, default **100 = no cap**). It limits what item offers, the term offer and the coupon can take off the **list** price together. Offers apply first;
the coupon gets only what is left. Example C with the cap set to 15 %: allowed ₹17,985.60, offers already took ₹11,990.40, so the coupon is cut from
₹10,791.36 to **₹5,995.20**; taxable ₹1,01,918.40, GST ₹18,345.31, total **₹1,20,263.71**.

The quote also reports what the customer saves: `listMonthlyMinor`, `listGrossMinor`, `offerSavingsMinor`, `offPercent` (so the UI can show "was ₹X, now ₹Y").

### 2.3 Sample catalogue used in this guide (NOT real prices)

| Item | Sample list price (per month, GST-excl.) |
|---|---|
| Seat | ₹499 |
| CRM module | ₹999 |
| HRMS module | ₹1,499 |
| Marketing module | ₹799 |
| Projects module | ₹699 |
| Finance module | ₹899 |
| Tier `base` | ₹0 (always) |
| Tier `starter` | ₹1,999 |
| Tier `growth` | ₹4,999 |
| Tier `business` | ₹9,999 |
| Term discount | 12 mo = 10 %, 24 mo = 15 %, 36 mo = 20 % |

### 2.4 Rules that apply to every quote

- **At least 1 module** and **at least 1 seat**. Minimum paid plan = 1 seat + 1 module on the Base tier (sample: ₹499 + ₹999 = **₹1,498/month** + GST = ₹1,767.64).
- **The browser never sends a price.** The client names seats, modules, tier, term, coupon, currency; the server prices it from the database.
- **Minimum charge**: ₹1 / $1 (`MIN_CHARGE_MINOR = 100`). A total below that is refused with `AMOUNT_TOO_SMALL` (exception: a monthly plan whose first month is fully covered by a coupon — see 5.3).
- **Price snapshot**: when a customer buys, the exact prices are stored on the subscription (`priceSnapshot`) and **never recomputed** from the catalogue. The snapshot also keeps the coupon's terms (`couponType`, `couponValue`, `couponMaxDiscountMinor`) and, from F15, the seat blocks (`seatBlocks`). For prepaid the original purchase figures are kept in `purchase`; each paid change is added to `adjustments` (F11). If the SuperAdmin changes prices later, existing customers keep their price until the SuperAdmin re-prices them (with ≥ 7 days notice, see 18.3).
- **Pricing version**: every price change bumps `pricingVersion` (`YYYY.MM.N`, e.g. `2026.12.3`). Quotes and subscriptions record the version they were priced at.

---

## 3. Building blocks and their parameters

### 3.1 Seats

| Parameter | Value | Notes |
|---|---|---|
| Price per seat | set by SuperAdmin, per currency, **versioned** | `PricingSettings.seatPrices[]` (`priceId` like `seat_INR_v3`) |
| `minSeats` | default **1** | minimum PAID seats; the owner's free seat is extra |
| `maxSeats` | default **500** (max allowed setting 100,000) | above this → "Talk to sales" (`SEATS_ABOVE_MAXIMUM`, `salesContact: true`) |
| Seat prices (F15) | seats the customer already has **keep the price they bought at**; seats added later pay today's price. Removing seats drops the **most expensive** first. A SuperAdmin reprice moves every seat to one new price | `seatBlocks` on the snapshot |
| Seat counted for | the owner (free seat) + every invited team member who is `pending` or `active` (suspended / archived do not count) | `seatsUsed()` |
| Buying fewer seats than people already holding one | refused: `SEATS_BELOW_TEAM_SIZE` | remove people first, or buy at least that many |
| Seat count on Free | 1 | |

**Example:** 5 seats at ₹499 = ₹2,495.00 per month.

### 3.2 Modules

Six sellable modules (`MODULE_KEYS`):

| Key | Name | Availability (default) | What it unlocks (API paths) |
|---|---|---|---|
| `crm` | CRM | live | leads, deals, clients, follow-ups, website / appointment / popup forms, field sales, sales targets, brand assets |
| `marketing` | Marketing | live | blog, internal links, glossary, campaigns, marketing integrations |
| `support` | Support | **coming_soon** (not purchasable) | — |
| `projects` | Projects | live | projects, boards, tasks, sprints, time tracking, saved views |
| `hrms` | HRMS | live | employees, attendance, shifts, leave, WFH, holidays, policies, onboarding, payroll, performance, recruitment |
| `finance` | Finance | live | product catalogue, quotations, client invoicing, expenses, client documents |

| Module parameter | Meaning |
|---|---|
| `monthlyMinor` (per currency, versioned) | flat monthly price per workspace, GST-exclusive |
| `availability` | `live` or `coming_soon`. Only `live` modules can be bought |
| `isActive` | SuperAdmin on/off switch |
| `discountPercent` | item offer discount, 0–95 |
| Old key `hr` | accepted and read as `hrms`; retired key `ai` is dropped |

A module is **purchasable** only if it is `live`, active, **and** has a price in the buyer's currency. Otherwise: `MODULE_NOT_AVAILABLE` / `MODULE_PRICE_NOT_SET`.

### 3.3 Usage tiers

| Tier | Storage | Emails/mo | AI credits/mo | WhatsApp credits/mo | Price |
|---|---|---|---|---|---|
| `base` | 1 GB | 1,000 | 1,000 | 1,000 | **₹0 — always included, auto-selected** |
| `starter` | 2 GB | 2,500 | 2,500 | 2,500 | set by SuperAdmin |
| `growth` | 10 GB | 10,000 | 10,000 | 10,000 | set by SuperAdmin |
| `business` | 50 GB | 25,000 | 25,000 | 25,000 | set by SuperAdmin |

(These are the **seeded defaults** in `config/plans.ts`; once seeded, the SuperAdmin edits tiers in the database and editing the file does **not** change a live tier.)

- The SuperAdmin can create more tiers: code = lowercase slug, 2–30 chars (`^[a-z][a-z0-9_-]{1,29}$`). `free` and `enterprise` are reserved.
- `trialDays` default **30** (0–365) per tier.
- Paid tiers carry `seats: null`: the seats a customer **buys** replace any tier seat limit.
- A tier is "sellable" if it is public and not `free`/`enterprise`.
- During a **trial**, the usage is always the **Base** tier's, whatever tier was chosen.

### 3.4 Billing terms

| Term | `billingType` | `termMonths` | Trial | Auto-renew |
|---|---|---|---|---|
| Monthly | `recurring` | 1 | yes (if eligible) | yes, by auto-debit |
| 1 year prepaid | `prepaid` | 12 | no | no |
| 2 years prepaid | `prepaid` | 24 | no | no |
| 3 years prepaid | `prepaid` | 36 | no | no |

### 3.5 Currencies

`INR` or `USD` only. Default = INR for an India-based workspace, USD for anyone else (decided from billing country → business country → phone country). The customer can choose until the **first plan starts**; after that the currency is **locked** on the workspace (`CURRENCY_LOCKED` 409). Only the SuperAdmin can change it.

---

## 4. Billing types: monthly vs prepaid

| | Monthly (recurring) | Prepaid (12 / 24 / 36 months) |
|---|---|---|
| How it is paid | Customer authorises an **auto-pay mandate** (UPI Autopay / card / eNACH / PayPal); our engine charges each month | One gateway order, paid up front |
| Free trial | Yes, 30 days, if the workspace is eligible | No |
| Coupon | Discounts **one charge** (the first paid month), worked out at charge time (F06) | Discounts the **whole purchase** |
| Term discount | none (0 % unless SuperAdmin sets one for 1 month) | per-term % set by SuperAdmin |
| Renewal | Automatic, every month, until cancelled. The billing day stays the day of the first paid period, e.g. 31 Jan → 28 Feb → 31 Mar → 30 Apr (F10) | Not automatic. Reminders at 30 / 7 / 1 days before the end, with a link that opens the Renew window (F05) |
| Buying while a paid plan runs | "Change plan" instead (section 11) | **Booked to start when the current term ends** (`scheduled`) |
| Gateways | Razorpay / Cashfree (INR), PayPal (USD, gateway-run) | Razorpay / Cashfree (INR), PayPal (USD) |
| After it ends unrenewed | 7-day grace if a charge fails, then Free | 7-day grace after the term ends, then Free |

**Combining them:**
- *Renewing prepaid during grace (F04):* the new term starts where the lapsed term ended (so a term ending 1 Mar and renewed on 7 Mar starts 1 Mar); after the plan has expired it starts on the payment date. Checkout shows the start date.
- *Renewing with a scheduled downgrade (F05):* the Renew window starts from the scheduled change (else the current plan), lets the customer edit seats, modules, tier and term, and prices the choice at today's catalogue.
- *Prepaid → monthly:* the mandate is set up now; the first monthly charge happens when the prepaid term ends (no trial).
- *Card-less trial → monthly:* the monthly plan is booked to start **now** and the trial ends the moment auto-pay is authorised. If the customer abandons checkout, the trial keeps running.
- *Card-less trial → prepaid:* paying ends the trial at once and the prepaid term replaces it.
- Only **one live** subscription and **one scheduled** subscription per workspace (enforced by database indexes), so two checkouts can't both succeed.

---

## 5. Coupons

SuperAdmin-managed discount codes.

### 5.1 Parameters

| Field | Meaning |
|---|---|
| `code` | stored upper-case; 3–32 chars of `A–Z 0–9 - _` (`^[A-Z0-9_-]{3,32}$`) |
| `description` | optional, ≤ 500 chars |
| `type` | `percent` (whole number 1–100) or `fixed` (whole number of paise/cents, ≥ 1) |
| `value` | the percent, or the minor-unit amount |
| `currency` | required for `fixed` (the coupon only works in that currency); empty for `percent` (any currency) |
| `appliesTo` | `prepaid`, `monthly`, or `both` (default `both`) |
| `validFrom` / `validUntil` | optional window; end must be after start |
| `maxRedemptions` | total uses across all workspaces; empty = unlimited |
| `isActive` | on/off |
| `redemptionCount` | uses that ended in a captured payment (or a fully discounted month) |
| `heldCount` | uses currently reserved by open checkouts |

### 5.2 Rules

- **Once per workspace**, guaranteed by a database unique index (`coupon_once_per_workspace`).
- The discount comes off the **gross total before GST**, never more than the gross: `percent → round(gross × value/100)`, `fixed → value` (capped at gross).
- **One coupon per purchase.**
- **Maximum discount and allowed plans (F13).** `maxDiscountMinor` caps what one purchase can take off (use it on percent coupons that run on prepaid). `allowedTerms` lists the terms the coupon works on (1, 12, 24, 36; empty = all). A coupon used on another term is refused with `COUPON_NOT_FOR_TERM`. Both are set in crm-admin → Coupons ("Maximum discount", "Allowed plans").
- **Lifecycle:** `reserved` when checkout starts (takes one use atomically against `maxRedemptions`, so the last use can't be sold twice) → `redeemed` when the payment is captured → `released` if checkout is abandoned (the workspace can try again). Stale reservations (> 48 h, nothing paid) are released automatically.
- **Terms are frozen** once any workspace has reserved or used the coupon (`code`, `type`, `value`, `currency`, `appliesTo`, `maxDiscountMinor`, `allowedTerms` can't change). Create a new coupon instead.
- **Anti-guessing:** more than **10 unknown codes in 10 minutes** per workspace → `COUPON_RATE_LIMITED` (429). The public calculator limits coupon requests to **20/hour per IP**.
- **PayPal monthly** (USD) does not support coupons: `COUPON_NOT_SUPPORTED`.

### 5.3 Monthly vs prepaid behaviour

- **Prepaid:** the discount applies to the whole purchase. A coupon that pushes the total below ₹1 is refused (`AMOUNT_TOO_SMALL`).
- **Monthly:** the discount applies to **one charge — the first paid month**. A percent coupon is calculated **at charge time on the plan then in force**, so a downgrade during the trial lowers the discount with it (F06). Example: a 50 % coupon taken on 100 seats and downgraded in trial to 1 seat + CRM (₹1,498): the first charge is ₹749 + GST = **₹883.82**, not ₹0. The amount actually discounted is what is recorded on the redemption and printed on the invoice. The regular monthly charge afterwards is the full price. If the discount makes that first month **under ₹1** (for example a 100 % coupon), the engine settles the month with **no debit** ("first month free") and advances the period.

Example (sample prices, 5 seats + CRM + HRMS + Growth, monthly, 20 % coupon `WELCOME20`):
- monthly subtotal ₹9,992.00; discount ₹1,998.40; taxable ₹7,993.60; GST ₹1,438.85 → **first charge ₹9,432.45**
- every month after that: ₹9,992.00 + GST ₹1,798.56 = **₹11,790.56**

### 5.4 Coupon error codes

`COUPON_NOT_FOR_TERM` (F13), `COUPON_NOT_FOUND`, `COUPON_INACTIVE`, `COUPON_NOT_STARTED`, `COUPON_EXPIRED`, `COUPON_NOT_FOR_BILLING_TYPE`, `COUPON_CURRENCY`, `COUPON_ALREADY_USED`, `COUPON_EXHAUSTED`, `COUPON_IN_USE`, `COUPON_RATE_LIMITED`, `COUPON_NOT_SUPPORTED`. On the **public calculator** an unusable coupon never fails the call — the price is shown without it and `coupon.error = COUPON_NOT_APPLICABLE`.

---

## 6. GST and currency

### 6.1 When GST applies

| Buyer | GST |
|---|---|
| Billing country India (any currency) | **18 %** |
| Billing country outside India | **0 %** — export of services, zero-rated under LUT |
| Country unknown (anonymous calculator) | INR → 18 %, USD → 0 % |

### 6.2 CGST + SGST vs IGST (invoice split)

The **total** GST is always 18 %. Only the split printed on the invoice differs:

| Supply | When | Split |
|---|---|---|
| `intra` | buyer's state = seller's state. The buyer's state code comes from the GSTIN's first 2 digits, otherwise from the state name; it is re-derived on every save (F08) | CGST 9 % + SGST 9 % |
| `inter` | buyer elsewhere in India | IGST 18 % |
| `export` | buyer outside India | no tax |

**Country and state (F07, F08).** The billing form uses a country dropdown that submits an **ISO code**, and a state dropdown for India. The server normalises common spellings, stores the ISO code and refuses unknown countries and states. A buyer in the seller's own state without a GSTIN gets CGST + SGST (seller `06`, buyer "Haryana"); change the state to "Delhi" and it becomes IGST. A GSTIN from one state with a different state entered is refused. Invoices already issued are never changed; `scripts/export-affected-invoices.ts` lists those whose split would differ, for finance.

Example on a taxable ₹10,000.00: intra → CGST ₹900 + SGST ₹900; inter → IGST ₹1,800; export → ₹0. Total = ₹11,800 / ₹11,800 / ₹10,000.

### 6.3 Buyer details required before paying

`legalName`, `country`, `address`; and for India also `postalCode` and either `state` or a valid `gstin`. Missing fields → `BILLING_DETAILS_INCOMPLETE` (422) with `missing[]`. These are saved with `PUT /api/billing/details` (GSTIN is validated; country and state are validated and normalised; the state code is derived each time).

---

## 7. Worked examples (full quotes)

All examples use the sample prices from 2.3 and an Indian buyer (GST 18 %) unless stated. Figures are from the real pricing code.

### Example A — Monthly, 5 seats, CRM + HRMS, Base tier

| Line | Calculation | Monthly |
|---|---|---|
| Seats | 5 × ₹499 | ₹2,495.00 |
| CRM | flat | ₹999.00 |
| HRMS | flat | ₹1,499.00 |
| Base tier | included | ₹0.00 |
| **Subtotal** | | **₹4,993.00** |
| GST 18 % | | ₹898.74 |
| **Monthly total** | | **₹5,891.74** |

Mandate ceiling (auto-pay limit) = 2 × ₹5,891.74 = **₹11,784.00** (rounded up to whole rupees).

### Example B — Same, upgraded to the Growth tier

Subtotal ₹4,993.00 + Growth ₹4,999.00 = **₹9,992.00**; GST ₹1,798.56; **₹11,790.56 per month**.

### Example C — Prepaid 12 months, Growth, coupon `SAVE10` (10 %)

Term discount 10 % is applied to every price first:

| Line | List/month | After 10 % term discount | × 12 months |
|---|---|---|---|
| Seats × 5 | ₹499.00 each | ₹449.10 each | ₹26,946.00 |
| CRM | ₹999.00 | ₹899.10 | ₹10,789.20 |
| HRMS | ₹1,499.00 | ₹1,349.10 | ₹16,189.20 |
| Growth tier | ₹4,999.00 | ₹4,499.10 | ₹53,989.20 |
| **Gross** | list ₹1,19,904.00 | monthly ₹8,992.80 | **₹1,07,913.60** |
| Coupon SAVE10 (10 % of gross) | | | − ₹10,791.36 |
| **Taxable** | | | ₹97,122.24 |
| GST 18 % | | | ₹17,482.00 |
| **TOTAL charged** | | | **₹1,14,604.24** |

Customer saving from the term offer alone: ₹11,990.40 (10 %). Coupon saves a further ₹10,791.36.

### Example D — Comparing terms (same plan, no coupon)

| Term | Effective monthly | Gross (before GST) | Total incl. GST |
|---|---|---|---|
| Monthly | ₹9,992.00 | ₹9,992.00 | ₹11,790.56 |
| 12 months (10 %) | ₹8,992.80 | ₹1,07,913.60 | ₹1,27,338.05 |
| 24 months (15 %) | ₹8,493.20 | ₹2,03,836.80 | ₹2,40,527.42 |
| 36 months (20 %) | ₹7,993.60 | ₹2,87,769.60 | ₹3,39,568.13 |

### Example E — Fixed coupon on a 36-month prepaid

Coupon `FLAT5000` = ₹5,000 off (`value: 500000`, `currency: INR`). Gross ₹2,87,769.60 − ₹5,000 = taxable ₹2,82,769.60; GST ₹50,898.53; **total ₹3,33,668.13**.

### Example F — Item discount stacked with the term discount

2 seats + CRM (10 % item discount) on a 12-month term (10 % term discount), Base tier: CRM becomes `round(99900 × 0.9 × 0.9)` = ₹809.19/month; seats ₹449.10 each. Monthly ₹1,707.39 (list ₹1,997.00), gross ₹20,488.68, GST ₹3,687.96, **total ₹24,176.64**. The customer sees "15 % off".

### Example G — Buyer outside India (USD, no GST)

Sample USD prices: seat $12, CRM $25, Marketing $20; 3 seats, monthly. Subtotal = 3 × $12 + $25 + $20 = **$81.00**, GST $0.00, **total $81.00** per month. (PayPal is the USD gateway.)

### Example H — 100 % coupon on a monthly plan

1 seat + CRM = ₹1,498.00; with a 100 % coupon the first charge is ₹0.00, which is below the ₹1 minimum, so the month is settled **without a debit** and the period advances; the next month is charged in full.

---

## 8. The customer journey, step by step

```
 Marketing site /pricing                        crm-front (logged in)                         Backend
 ─────────────────────                          ─────────────────────                         ───────
 1. "Build your plan" calculator  ──────────►   POST /api/v1/pricing/calculate (public)
    seats, modules, tier, term, coupon          → itemised lines, all 4 terms side by side
 2. Save configuration             ──────────►   POST /api/v1/pricing/configurations
    (gets configurationId + sessionToken)       → stored for N days (default 7)
 3. Register / log in
 4. Claim configuration                         POST /api/billing/configurations/:id/claim
 5. Fill billing details                        PUT  /api/billing/details
 6. Pick: free trial / monthly / prepaid
        ├─ card-less trial                      POST /api/billing/configurations/:id/start-free-trial
        ├─ monthly (+30-day trial if eligible)  POST /api/billing/configurations/:id/checkout  (monthly)
        │                                         → mandate checkout → POST /api/billing/verify-subscription
        └─ prepaid 12/24/36                     POST /api/billing/configurations/:id/checkout  (prepaid)
                                                  → gateway order → POST /api/billing/verify-order
 7. Poll status                                 GET  /api/billing/status/:id
 8. Webhook from gateway (the real confirmation) → finalizePayment → plan opens, invoice issued
```

Notes:
- **The webhook, not the browser, is the real confirmation.** The browser callback only verifies a signature and re-reads the payment from the gateway; the same finaliser handles both, so nothing is applied twice.
- A saved **configuration** is re-priced every time it is read (`priceChanged: true` if prices moved). A configuration becomes `locked` once a checkout starts from it (`CONFIGURATION_LOCKED`). Expiry = `configurationTtlDays` (1–90, default 7).
- If the customer wants **more seats than `maxSeats`**, they use `POST /api/v1/pricing/sales-requests` (10 per hour per IP) — fields: `name`, `email` (required), `phone`, `company`, `seats`, `modules`, `currency`, `message`, `configurationId`.
- An **affiliate `referralCode`** can be sent on subscription / order / trial calls. It is validated with the partner service before payment (`REFERRAL_CODE_INVALID`, `REFERRAL_UNAVAILABLE`) and only before the first payment. Add-ons never earn commission.
- Inside the app: **Settings → Billing** (`/dashboard/billing`), checkout at `/billing/checkout`, gateway return at `/billing/return`. SuperAdmin pricing screens: **crm-admin → Pricing** (tabs: Seats, Modules, Tiers, Terms, Add-ons, History) and **Coupons**.

---

## 9. Free trials

There are **two kinds**:

### 9.1 Card-less free trial (`POST /api/billing/free-trial` or `/configurations/:id/start-free-trial`)

- No payment method, nothing charged, nothing renews.
- The customer gets the **chosen seats and modules** with **Base-tier usage** for the tier's `trialDays` (default **30**).
- Only a **monthly** configuration can start it (`TRIAL_MONTHLY_ONLY`).
- When it ends, the workspace goes back to **Free** (data is kept) until a plan is bought. Notice 3 days before the end; expiry job runs hourly.
- Buying a plan during the trial ends it immediately (see section 4).

### 9.2 Trial with mandate (monthly checkout, `POST /api/billing/subscriptions`)

- The customer authorises auto-pay now; **no charge for 30 days**; the first debit is on day 31 at the full price.
- Notice "first charge in 3 days" is sent (`TRIAL_ENDING_NOTICE_DAYS = 3`).
- Cancelling during the trial → no charge ever.

### 9.3 Eligibility

One trial per workspace, ever (`User.billing.trialUsedAt`). Not allowed if the workspace already had a paid purchase or a trial (`TRIAL_NOT_AVAILABLE`). Not available after a prepaid term or over a card-less trial (those start paying immediately).

### 9.4 What a trial includes

Seats and modules chosen at checkout; Base usage (1 GB storage, 1,000 emails, AI and WhatsApp credits) **regardless of tier chosen**. **Usage add-ons cannot be bought during a card-less trial** (`TRIAL_RUNNING`) — buy a plan first.

---

## 10. Monthly auto-pay engine (mandates)

Monthly INR plans run on **our own engine**: the gateway only stores a **mandate**; we decide when and how much to charge.

### 10.1 Setup

`POST /api/billing/subscriptions` creates the subscription as `incomplete`, then creates the mandate at the gateway. After the customer authorises it, `POST /api/billing/verify-subscription` re-reads the mandate from the gateway; the subscription becomes `trialing` (or `active` and charged now).

| Parameter | Value |
|---|---|
| Mandate methods (`mandateMethod`) | `upi`, `card`, `emandate` (Razorpay), `enach` (Cashfree). PayPal uses its own subscription flow |
| **Mandate ceiling** | `ceil(monthlyTotal × multiplier / 100) × 100`. Multiplier = `BILLING_MANDATE_MULTIPLIER` (default **2**, allowed 1–10), applied to the GST-inclusive monthly total |
| Card/UPI auto-debit cap | `MANDATE_AUTODEBIT_LIMIT_INR` default **₹15,000** (RBI rule). Above that the customer is steered to eNACH, otherwise each month needs their approval |
| Pre-debit notice | ≥ **24 hours** before every debit (`PRE_DEBIT_NOTICE_HOURS`), stating the exact amount and date |
| Charge lead time | UPI (Razorpay) and Cashfree debits are raised **26 h** early; card / eNACH on the day |

If a new price would exceed the mandate ceiling, the engine does **not** charge; it sets `mandateReauthRequired` and asks the owner to re-authorise before the due date.

### 10.2 Each month

`chargeScheduler` (every 15 min) for each active monthly plan with an active mandate:
1. Sends the **pre-debit notice** ≥ 24 h ahead.
2. Raises **one** charge for exactly what is owed (idempotent: one intent per subscription + due date + attempt, so a duplicate run can never double-debit).
3. On capture: period advances by one month, invoice issued, next charge date set.
4. Pending plan changes take effect on this charge: first the **customer's** scheduled change, then a platform **reprice** on top (F01, F02). The same composed result is used for the mandate ceiling check, the pre-debit notice and the subscription summary.
5. The billing day is the anchor day of the first paid period; short months end on their last day and the next period returns to the anchor (F10).

### 10.3 PayPal (USD)

PayPal has no merchant-initiated recurring, so USD monthly plans use **PayPal's own subscription** (`engine: 'gateway'`): fixed amount charged by PayPal; coupons not supported on monthly.

**Downgrades on PayPal (F03).** When a decrease is scheduled, the PayPal subscription is cancelled at the cycle end, the owner is asked to authorise auto-pay at the new amount (`autopay-required`), and a failed cancellation alerts the SuperAdmin. If the customer cancels the scheduled change, they are asked to authorise again at the current amount. A gateway charge that does not match the expected amount is held for review (`needs_review`) and never reduces the plan. **Check this in the PayPal sandbox before release.**

### 10.4 Changing the payment method

`POST /api/billing/payment-method` `{ gateway, mandateMethod }` — sets up a replacement mandate while the plan stays live; takes effect from the next charge.

---

## 11. Changing a plan: upgrades, downgrades, proration

Seats, modules and tier can be changed at any time with `POST /api/billing/change-plan/preview` (read-only) and `POST /api/billing/change-plan`. The `modules` list is the **full list wanted**; `seats` and `tierCode` are optional (omitted = keep).

### 11.1 Rules

| Situation | What happens |
|---|---|
| **Trial** | Applied immediately, nothing to pay; first debit later is at the new price |
| **Increase** (monthly total goes up) | Pay the **prorated difference now**; the change opens when the payment lands |
| **Mixed change (F14)** | Additions (a module, a higher tier, more seats) are charged now; removals are **scheduled** for the next charge / renewal. A removal never reduces what an addition costs, and the response carries both `immediate` and `deferred` |
| **Decrease** | Applies from the **next charge** (monthly) or **next renewal** (prepaid). **No refund**. The customer cancels a scheduled decrease with `DELETE /api/billing/change-plan`; that only removes the customer's own change (`NO_SCHEDULED_CHANGE` if there is none) and never a platform reprice (F01) |
| **Removed item** | No credit for the rest of the period, in any case |
| **Kept items** | Stay at the price originally bought. Seats already held keep their price; **seats added now pay today's seat price** (F15). Only **new** items (an added module, a different tier) are priced at today's offer for the plan's term |
| **Blockers** | Fewer seats than people holding one, or a lower tier whose limits current usage exceeds (seats, storage, projects) → `DOWNGRADE_BLOCKED` with `blockers[]` |
| **No change** | `NO_CHANGE` (422) |
| **Over the mandate ceiling** | `needsAutopay: true` — owner must re-authorise |

### 11.2 Proration formula

```
charge = (newMonthly − oldMonthly) × termMonths × remainingFraction        (0 if not an increase)
remainingFraction = (periodEnd − now) / (periodEnd − periodStart)          (0–1)
```

then the charge is **rounded to a whole rupee/dollar** (minimum ₹1) and GST is added. For prepaid, "period" = the whole term, so `termMonths` is 12 / 24 / 36.

**Example 1 — add a module mid-month (monthly).** Plan from Example A (₹4,993/mo). Add Marketing (+₹799) exactly halfway through the billing period (fraction 0.5): raw = 799 × 1 × 0.5 = ₹399.50 → rounded **₹400.00** → GST ₹72.00 → **pay ₹472.00 now**. New monthly subtotal ₹5,792.00 from the next period.

**Example 2 — add a module on a 12-month prepaid, 25 % of the term elapsed (fraction 0.75).** raw = 799 × 12 × 0.75 = **₹7,191.00** → GST ₹1,294.38 → **pay ₹8,485.38**.

**Example 3 — add 3 seats with 10 of 30 days left.** 3 × ₹499 × 1 × (10/30) = **₹499.00** (+ GST).

### 11.3 How the increase is collected

- Card / eNACH mandates are charged directly; otherwise a checkout opens (`{ pending, intentId, viaMandate, checkoutSession }`).
- Responses: `{ applied }` (immediate, nothing to pay), `{ pending, … }` (waiting for payment), or `{ scheduled, effectiveAt }` (decrease).

---

## 11b. Extra purchases and the common pool

Besides changing the running plan (section 11), a workspace with a paid plan can buy **extra seats and modules as a separate purchase**, each with its **own term, payment, invoice and end date**. The main plan is not touched. An extra is either **monthly** (its own auto-pay mandate, renews every month until cancelled) or **prepaid for 12, 24 or 36 months** (paid once).

| | |
|---|---|
| Who can buy | Same rules as add-ons (section 12.1): a paid plan that is active, not past due, not ending. |
| What is bought | Seats (at least 1) and, optionally, modules. No usage tier: extras never add free usage. |
| Terms | **Monthly** (auto-renews), or **12, 24 or 36 months** paid once. Each term uses the term discount set by the SuperAdmin; the same seats and modules are shown at all four terms before paying. |
| Starts / ends | Prepaid: starts on the payment date, ends exactly `termMonths` later; reminders 7 and 1 days before; it never renews by itself. Monthly: starts when its auto-pay is authorised (first month charged straight away), renews every month until cancelled. Either way, when it ends the seats and modules leave the pool. |
| Monthly extras are full subscriptions | Own mandate (Razorpay / Cashfree only — PayPal cannot debit on our schedule), own pre-debit notice, charge, invoice, retries, 7-day grace and expiry (sections 10 and 14). No trial and no coupon. Cancel (stops at the end of the paid month), keep renewing, or pay now if past due — per purchase, from **Everything you have**; none of it touches the main plan. |
| Coupons | Not supported on extra purchases. |
| Payment | One gateway order (`purpose: extra_purchase`); the `ExtraPurchase` row is created by the payment finaliser, once per payment. |

**The pool.** A workspace's access is the main plan plus every extra purchase that is running:

- **Seats** = main seats + the seats of every running extra (10 + 20 = 30).
- **Modules** = every module any running purchase includes (a union; buying a module you already have only matters for after the other purchase ends).
- **Usage** (storage, AI, WhatsApp, emails) = the main plan's tier + add-ons. Extras add none.
- If the main plan has ended but an extra is still running, the workspace stays active on the extra's seats and modules (owner seat + extra seats).

*Example.* 10 seats + CRM prepaid for 12 months. Two months later the customer buys 20 more seats + CRM + Projects for 12 months. The workspace now has 30 seats and CRM + Projects; when the extra ends it is back to 10 seats and CRM. Each purchase has its own payment and invoice, and both show in **Everything you have**.

**API:** `GET /api/billing/purchases` (main plan, extras, add-ons with end dates, pooled totals), `POST /api/billing/extra/quote` `{ seats, modules, termMonths }` (priced at the chosen term and at every term), `POST /api/billing/extra/orders` `{ seats, modules, termMonths: 12|24|36, gateway }` (paid once), `POST /api/billing/extra/subscriptions` `{ seats, modules, gateway?, mandateMethod? }` (monthly, own auto-pay), and per monthly extra `POST /api/billing/purchases/:id/cancel | /reactivate | /pay-now`.
**Screens:** `/pricing?mode=add-seats` (tab "New purchase" with the term picker; tab "Upgrade your plan" is section 11), and **Settings → Billing → Everything you have**.
**Data model:** a monthly extra is a `Subscription` row with `isExtra: true` and `extraKey` = its own id. Every lookup of "the workspace's plan" skips extras; the unique indexes are now `one_<status>_main_subscription_per_workspace` for incomplete / trialing / active / past_due (one main plan in each live status + any number of extras), replacing `one_live_subscription_per_workspace`. They use a plain `status` equality filter because a partial index with `$in` fails on MongoDB older than 6.0 (error `CannotCreateIndex`). **Deploy step:** run `npx ts-node scripts/migrate-billing-faults.ts` once (it swaps the index; first with `--dry-run` on a copy of the data).
**Known limits:** a downgrade of the main plan is still checked against the main plan's own seats (extras are not counted); a monthly extra's price changes only when the SuperAdmin re-prices it, like any subscription; affiliate partners are not sent a second "subscription created" event for an extra.

---

### 11c. Billing dashboard feed (`GET /api/billing/subscriptions`)

One call feeds the Billing screen (`BillingDashboard.jsx`). Every purchase is split into rows that each have their own price, billing cycle, end date, payment state, access state and auto-renew flag: the main plan becomes a **Seats** row plus one row per **module** (they share the plan's term), and every extra purchase becomes the same with its own term.

| Part | Rule |
|---|---|
| Metrics | *Monthly recurring* = monthly rows still renewing. *Prepaid, per year* = prepaid rows at 12 × their monthly price, so 12 / 24 / 36 month terms compare. They are never added together. *Total seats* = paid seats + extras + the 1 free owner seat (10 paid = 11). |
| Free owner seat | Always shown, ₹0, no expiry, no renewal. It is not a row you can buy or cancel. |
| Payment state | active · trial · grace (past due) · ending (stops at term end) · expired. A prepaid row past its end date reads expired even if the status has not been swept yet. |
| Access state | active · **owner access** (a module that is paid and running while no paid seat is running: only the owner can use it) · grace · blocked (expired). Server-side enforcement is still the entitlement service; this is what the screen shows. |
| Actions | Extras only: Stop renewing, Keep renewing, Pay now, Update auto-pay. The main plan is managed in the Plan section. |
| Wallets | Email, AI and WhatsApp from the existing credit accounts; AI / WhatsApp show "Coming soon" until metering is on. |
| History | Captured / refunded payments, newest first, plus add-on packs. |
| Services tab | Hosting, domains, dedicated IP and marketing retainers are **not in this code base**, so the tab says so. They need their own products, price versions and provisioning adapters first (handover section 2). |

Tests: `tests/billingDashboard.test.ts`, `src/components/billing/__tests__/BillingDashboard.test.jsx`.

### 11d. SuperAdmin billing dashboard (crm-admin)

Admin → Workspaces → a workspace shows the same dashboard the customer sees (`AdminWorkspaceBilling.jsx`), plus controls only a SuperAdmin has. Backend: `services/payments/adminBillingService.ts`; routes under `/api/superadmin/billing/workspaces/:workspaceId/*` (all `requireSuperAdmin`, every write audit-logged with the admin as actor).

| Control | Endpoint | Rule |
|---|---|---|
| View rows, metrics, wallets, history, main-plan facts | `GET …/dashboard` | Same feed as the customer's `GET /api/billing/subscriptions`, plus gateway, pending change, pending reprice. |
| Stop / keep renewing a monthly extra | `POST …/purchases/:id/cancel`, `/reactivate` | Acts on that purchase only; stays active to the end of the paid month. |
| End a prepaid extra now | `POST …/purchases/:id/end` `{ reason }` | Reason required. Seats and modules leave the pool at once. **No refund is made here** — refund the payment separately (Payments & invoices tab). |
| Grant free extra seats / modules | `POST …/extras/grant` `{ seats, modules, termMonths 1–36, note }` | Note required. No payment, no invoice; shows in the pool like any extra. |
| Extend trial / grace, end main plan, withdraw a scheduled price change | existing `…/override`, `DELETE /subscriptions/:id/reprice` | Unchanged. |
| Refund a payment | existing `POST /payments/:id/refund` | Reason required. |

Tests: `tests/adminBilling.test.ts`, `src/components/billing/__tests__/AdminWorkspaceBilling.test.jsx` (crm-admin).

## 12. Usage add-ons (top-ups)

Extra **emails, AI credits, storage (GB), WhatsApp credits**, bought on top of a running plan, in **any quantity** (slider or typed number), paid once.

### 12.1 Who can buy

Only a workspace with a **paid plan that is `active`** (or a trial **with a payment method**). Refused with:

| Code | Why |
|---|---|
| `NO_ACTIVE_PLAN` | no plan yet — build a plan first |
| `TRIAL_RUNNING` | card-less free trial — buy a plan first |
| `PAYMENT_DUE` | plan is past due — pay first |
| `PLAN_ENDING` | plan is set to cancel at period end |
| `BILLING_DETAILS_INCOMPLETE` | add billing details first |
| `CURRENCY_LOCKED` | asked for a currency other than the workspace's |

### 12.2 The four resources

| Resource key | Label | Slider default min / max / step | Unit | Validity |
|---|---|---|---|---|
| `emailCredits` | Emails | 5,000 / 1,000,000 / 1,000 | email | **carries over until used** (never expires) |
| `aiCredits` | AI credits | 1,000 / 500,000 / 1,000 | AI credit | **1 month** |
| `storageBytes` | Storage | 1 / 1,000 / 1 | GB (stored as bytes) | **1 month** |
| `whatsappCredits` | WhatsApp | 1,000 / 500,000 / 1,000 | WhatsApp credit | **1 month** |

The SuperAdmin can override min / max / step per resource.

### 12.3 What the SuperAdmin sets per add-on (`AddOnPricing`)

| Field | Meaning |
|---|---|
| `isActive` | on sale or not (**nothing is on sale until a price is set and it is switched on**) |
| `unitPrices { INR, USD }` | the price of **ONE** unit in major units, decimals allowed (e.g. `0.5`, `0.0499`) |
| `discounts[]` | quantity ranges `{ fromQty, toQty, percent }` (`toQty` empty = "and above"; 0–95 %). **Graduated (F09):** each range's percent applies only to the units inside it. A unit on a shared edge (e.g. the 10,000th) takes the **higher** range. Outside every range = no discount |
| `gstApplicable` | ticked = 18 % GST added for Indian buyers; unticked = sold **without** GST |
| `minQty` / `maxQty` / `stepQty` | slider limits |

### 12.4 Price formula

```
gross    = quantity × unitPrice                 (rounded to paise)
discount = Σ over slabs ( units in the slab × unitPrice × that slab's percent )   (summed exactly, rounded once)
price    = gross − discount                     (GST-exclusive)
GST      = 18% of price, only if (addOn.gstApplicable AND buyer owes GST (India))
total    = price + GST
```

The quote lists the slab breakdown (`slabs[]`: `fromUnit`, `toUnit`, `units`, `percent`, `grossMinor`, `discountMinor`) and the add-on window shows it. Price never falls as quantity rises.

Quantity rules: a **whole number**, within `minQty`–`maxQty`, and `(quantity − minQty)` a multiple of `stepQty` (else `ADDON_QUANTITY_INVALID`). Total below ₹1 → `AMOUNT_TOO_SMALL`.

### 12.5 Examples (sample add-on prices)

Emails at ₹0.50 each, discount ranges: 5,000–10,000 = 5 %, 10,000–50,000 = 10 %, 50,000+ = 15 %; GST on. Graduated slabs (F09):

| Quantity | Gross | Discount | Price | GST 18 % | **Total** | Effective per email |
|---|---|---|---|---|---|---|
| 5,000 | ₹2,500.00 | ₹0.03 | ₹2,499.97 | ₹449.99 | **₹2,949.96** | ₹0.50 |
| 10,000 | ₹5,000.00 | ₹125.05 | ₹4,874.95 | ₹877.49 | **₹5,752.44** | ₹0.4875 |
| 20,000 | ₹10,000.00 | ₹625.05 | ₹9,374.95 | ₹1,687.49 | **₹11,062.44** | ₹0.4687 |
| 49,000 | ₹24,500.00 | ₹2,075.05 | ₹22,424.95 | ₹4,036.49 | **₹26,461.44** | ₹0.4577 |
| 50,000 | ₹25,000.00 | ₹2,125.08 | ₹22,874.92 | ₹4,117.49 | **₹26,992.41** | ₹0.4575 |
| 100,000 | ₹50,000.00 | ₹5,875.08 | ₹44,124.92 | ₹7,942.49 | **₹52,067.41** | ₹0.4412 |

Each range's percent applies only to the units inside it, so **49,000 costs ₹22,424.95 and 50,000 costs ₹22,874.92** — a larger order never costs less. (The old whole-quantity rule gave ₹22,050 and ₹21,250 for the same two orders.) The discount at the same percentages is now smaller; product should review the percentages.

- **Storage 10 GB** at ₹100/GB, no discount, GST on: ₹1,000.00 + ₹180.00 = **₹1,180.00**.
- **AI credits 5,000** at ₹0.20 each, GST **unticked**: **₹1,000.00**, no tax.
- **Emails 20,000 for a buyer outside India:** same ₹9,374.95 price (graduated slabs) but **no GST** (`gstExcludedReason: 'outside_india'`). When GST is excluded because the SuperAdmin unticked it, the reason is `'not_charged'`.

### 12.5b Add-on term (months)

AI credits, storage and WhatsApp add-ons can be bought for **1, 3, 6 or 12 months** (`months` on the quote and order). Buying N months buys **N times the amount at once**: N × the credits, valid for N months, and the volume discount applies to the whole amount. Example: 5,000 AI credits for 6 months = 30,000 credits valid 6 months, priced as 30,000. Emails never expire, so they have no term. Each add-on is its own payment and invoice and appears in the pool.

### 12.6 Purchase flow

```
GET  /api/billing/addons            → resources on sale (slider range, presets, unit price, discounts), eligibility, running add-ons
POST /api/billing/addons/quote      { resource, quantity }          → priced server-side, nothing created
POST /api/billing/addons/orders     { resource, quantity, gateway } → PaymentIntent + gateway checkout
POST /api/billing/verify-order      (after paying)                  → signature check, payment fetched from gateway
GET  /api/billing/status/:intentId  (poll)
```

- Only **one open add-on order** at a time — starting another cancels the previous one.
- Nothing is granted until the payment is **captured**. The `UsageAddOn` row is created by the payment finaliser (unique per payment intent, so the same payment can never grant twice).
- **Emails**: credited **once** to the workspace's email-credit balance (`purchasedCredits`), carried over until used. They are deliberately **not** added to the tier's monthly email limit (that would count them twice).
- **AI / storage / WhatsApp**: added on top of the plan's limits for **1 month** from payment (`ADDON_VALID_MONTHS = 1`), then they fall away. Several add-ons stack.
- **Credits are metered (F12).** Email, AI and WhatsApp credits each use reserve → consume (on success) → release (on failure), with a ledger row per use (`UsageCreditAccount`, `UsageCreditLedger`). An action at zero balance is refused with `INSUFFICIENT_CREDITS` (HTTP 402); a campaign pauses with a reason. A paid AI or WhatsApp add-on grants purchased credits. Metering applies only when `ENFORCE_PLAN_LIMITS=true` and the plan allowance is finite. Switch the AI and WhatsApp add-ons on only after metering is confirmed.
- A refunded / revoked add-on is marked `cancelled` by the SuperAdmin.
- An invoice is issued with one line equal to the taxable amount.
- **Add-ons earn no affiliate commission** and don't count in the commission payment numbering.
- Legacy: the older fixed "packs" (`packCode: starter | growth | business`, mirroring a usage tier's amounts at the tier's monthly price, valid 1 month) still work through the same endpoint.

---

## 13. What a workspace can use (entitlements and gating)

Every gate asks one service (`entitlementService.getEntitlements`, cached 60 s, cleared on every billing change so a payment unlocks access immediately).

### 13.1 States

| State | When | Access |
|---|---|---|
| `free` | no live plan | Free limits; paid features locked |
| `trialing` | trial running | chosen seats + **only the modules chosen**, Base usage |
| `active` | paid and running | seats + modules bought, the tier's usage |
| `cancelling` | active but set to end | same as active until the period ends |
| `past_due` | failed charge / prepaid term ended, **within grace** | same as active, banner shown |
| `expired` | grace over / ended | back to Free; **data is kept, never deleted** |

### 13.2 Strict module lock

For seat-based (v3) plans, a path of a module the workspace did **not** buy returns `403 MODULE_NOT_IN_PLAN` ("the selected seats can only use the selected modules"). Other 403 codes: `SUBSCRIPTION_EXPIRED`, `FEATURE_NOT_IN_PLAN`. If the entitlement lookup fails, paid features fail **closed** with `503 ENTITLEMENT_UNAVAILABLE`; login, billing and recovery are never gated.

Paid-only features (Free workspaces can't use them): global search, role-based access, clients, product catalogue, quotations & e-signature, invoicing, file attachments (new uploads), leave, expenses, employee onboarding, payroll, follow-up manager, import/export.

### 13.3 Limits on a paid workspace

- **Seats** = paid seats bought **+ 1 free owner seat** (replaces any tier seat limit): 10 paid seats = 11 in total, and extras add on top (`FREE_OWNER_SEATS` in `config/plans.ts`). Existing subscriptions keep their price; they gain the owner seat. If a workspace is over its cap (downgrade/expiry), the owner and the **earliest-added** members keep their seat; everyone else is locked out.
- **Usage** (storage, AI, email, WhatsApp) = the tier's values (Base during trial) **plus active add-ons**.
- Module-scoped limits fall back to the Free value if that module isn't owned — e.g. `maxProjects`, `maxActiveTasks`, `timeTracking` need **Projects**; `maxDealPipelines`, `maxForms` need **CRM**.

### 13.4 Enforcement switch

**Nothing is blocked until `ENFORCE_PLAN_LIMITS=true`.** Entitlements are computed and reported (`GET /api/billing/me`, `/entitlement`) but not enforced. Turning it on moves every workspace without a paid subscription to Free limits — **including the 1-seat cap, so team members of free workspaces lose access.** Grandfather existing customers (SuperAdmin override) **before** switching it on.

---

## 14. Failed payments, grace period, expiry

| Event | Timeline |
|---|---|
| Monthly charge fails | Subscription → `past_due`; **grace = 7 days** (`BILLING_GRACE_DAYS`, 0–60) |
| Automatic retries (our engine) | on **day 1, 3 and 5** after the failure (`CHARGE_RETRY_DAYS`) |
| Reminders to the owner | day 1, 3, 5 (`DUNNING_REMINDER_DAYS`) with a pay-now link |
| Customer pays manually | `POST /api/billing/pay-now` — checkout; auto-pay mandate stays in place |
| Grace ends unpaid | Subscription → `expired`; paid modules locked; **data kept**; mandate stopped |
| Prepaid term ends unrenewed | → `past_due`, 7-day grace, then `expired`. Reminders 30 / 7 / 1 days **before** the end. Renewing during grace starts the new term at the end of the lapsed term, not on the payment date (F04) |

If a charge is already sent to the bank when the customer cancels, it is refunded if it still goes through.

---

## 15. Cancel, reactivate, refund

### 15.1 Cancel — `POST /api/billing/cancel-subscription` `{ reason }`

| Plan state | Result |
|---|---|
| Monthly, active | Stops renewing; access continues to the paid-through date; mandate revoked at period end |
| Trial | Ends at trial end; **no charge** |
| Past due | Ends **immediately** (Free) |
| Prepaid | Not cancellable (`PREPAID_NO_RENEWAL`) — it simply ends. Cancels any **monthly plan booked to follow it** |
| Manual billing | `MANUAL_BILLING` — contact support |

### 15.2 Reactivate — `POST /api/billing/reactivate`

Undo a cancellation before the period ends. If the mandate is still active, charges just resume; otherwise `needsAutopay: true` (re-authorise). Not possible if the plan ends because the customer bought a prepaid term (`SWITCHED_TO_PREPAID`).

### 15.3 Refunds

- **Only the SuperAdmin can refund.** The customer (owner/Admin) asks with `POST /api/billing/refund-requests` `{ paymentId, amountMinor?, reason }` (omit amount = full remaining; one open request per payment, `REQUEST_OPEN`).
- SuperAdmin approves/rejects (`/api/superadmin/billing/refund-requests/:id/approve|reject`) or refunds directly (`POST /api/superadmin/billing/payments/:id/refund`).
- Refund must be between 1 and the remaining refundable amount; a `captured`, `partially_refunded` or `disputed` payment only. Partial refunds depend on the gateway (all three support them).
- A refund issues a **credit note**; a full refund marks the invoice `credited`; the ledger updates when the gateway confirms (webhook).
- Refund on a **GST-excluded** sale carries no tax (the amount never had GST).
- A refund also sends a `payment.refunded` event to the affiliate partner service.
- **No automatic refund on downgrade or module removal.**

---

## 16. Invoices and credit notes

- Issued **only after money is received**, inside the same database transaction as the payment (so an aborted payment never burns an invoice number).
- **Numbering** is gap-free per series per **Indian financial year (Apr–Mar, IST)**: invoices `KF/26-27/000123`, credit notes `KFCN/26-27/0001` (prefixes are configurable in the seller profile; defaults `KF` / `KFCN`; 6-digit / 4-digit sequence).
- The seller company and buyer details are **snapshotted** at issue time.
- **Held if the seller profile is incomplete** (legal name, GSTIN, address, city, state, state code, PIN, SAC code, signatory; plus LUT ARN and year for export invoices). The payment is flagged and the SuperAdmin issues pending invoices with `POST /api/superadmin/billing/invoices/issue-pending`; the customer can also trigger `POST /api/billing/payments/:id/invoice` (`INVOICE_NOT_READY` if still incomplete).
- Invoice lines are **itemised** (Seats × N, each module, the tier if it costs anything, less coupon) and must add up to the taxable amount; otherwise a single summary line is used.
- The PDF is rendered **once** after commit by a background outbox and stored privately on S3; downloads use a short-lived signed URL (`GET /api/billing/invoices/:id/download`, `/pdf`, `/file`).
- Amount in words uses Indian numbering (crore / lakh / thousand) for INR.
- Invoices are issued by **KeywordsFly**, whatever product name the checkout shows (`PRODUCT_NAME`, default "Cubigent"; `INVOICE_BRAND_NAME`).

---

## 17. Payment gateways and demo mode

| Gateway | Currencies | Used for | Notes |
|---|---|---|---|
| **Razorpay** | INR | one-time orders, monthly mandates (UPI Autopay, card, eMandate) | merchant-initiated recurring; partial refunds |
| **Cashfree** | INR | same | merchant-initiated recurring; partial refunds |
| **PayPal** | USD | one-time orders; monthly via PayPal's own subscription | no coupons on monthly; needs `PAYPAL_CLIENT_ID/SECRET/WEBHOOK_ID` |
| **Manual / bank transfer** | INR, USD | SuperAdmin-only (manual payments, overrides) | `POST /api/superadmin/billing/workspaces/:id/payments` |

- Payment methods offered per gateway: Razorpay one-time `upi, netbanking, card` / recurring `upi, emandate, card`; Cashfree one-time `upi, netbanking, card` / recurring `upi, enach, card`; PayPal `paypal, card` / recurring `paypal`.
- A gateway without keys shows as "Coming soon". The SuperAdmin can switch gateways on/off and set the default (`/api/superadmin/billing/gateways`). A **circuit breaker** hides a gateway after 5 API errors in 5 minutes, for a 10-minute cool-down.
- **Webhooks** (`/api/webhooks/payments/:gateway`) go into a **durable queue** (worker every 15 s; retry back-off 1 min → 5 min → 15 min → 1 h → 6 h → 24 h; up to 10 attempts, then dead-letter; SuperAdmin can replay).
- **Safety checks:** before applying a payment the captured **amount, currency, order and workspace** are compared with the expected `PaymentIntent`; any mismatch → recorded as captured + **`needs_review`**, nothing opens until the SuperAdmin approves.
- **Demo mode:** turns on automatically when the app URL host is in `DEMO_PAYMENT_HOSTS` (default `crm.keywordsfly.com`), or force with `DEMO_PAYMENTS=true|false`. No gateway is called; checkout shows a dummy window with "Payment successful / failed", and the rest of billing (plan activation, GST invoice, add-ons, ledger) runs for real. `POST /api/billing/demo/complete` exists only in demo mode.

---

## 18. SuperAdmin: how prices are managed

All under `/api/superadmin/billing/*` (crm-admin → Pricing / Coupons), guarded by admin permission `pricing` (or `coupons`, `salesRequests`).

### 18.1 What can be set

| What | Endpoint | Body |
|---|---|---|
| Seat price | `PUT /pricing-settings/seat-prices` | `{ currency, monthlyMinor }` (e.g. `49900`) |
| Module price | `PUT /modules/:key/prices` | `{ currency, monthlyMinor }` |
| Module on/off, availability, discount, name | `PUT /modules/:key` | `{ isActive, availability, discountPercent, … }` |
| Tier price | `PUT /plans/:code/prices` | `{ currency, monthlyMinor }` (`base` is always free → `BASE_TIER_FREE`) |
| Tier limits / discount / trial days | `PUT /plans/:code` | `{ limits, discountPercent, trialDays, … }` |
| Create / delete tier | `POST /plans`, `DELETE /plans/:code` | |
| Min/max seats, config TTL | `PUT /pricing-settings` | `{ minSeats, maxSeats, configurationTtlDays }` |
| Term discounts + badges | `PUT /pricing-settings` | `{ termOffers: [{ termMonths, discountPercent, badge }] }` |
| Add-on pricing | `PUT /addon-pricing/:resource` | `{ isActive, gstApplicable, minQty, maxQty, stepQty, unitPrices: { INR, USD }, discounts: [{ fromQty, toQty, percent }] }` |
| Coupons | `GET/POST /coupons`, `GET/PUT/DELETE /coupons/:id`, `/coupons/:id/redemptions`, `/coupons/:id/recount`, `/coupons/redemptions/:id/release`, `/coupons/check-code` | |
| Seller profile (invoice details) | `GET/PUT /seller-profile` | validated (GST state code, GSTIN, PAN, etc.) |

### 18.2 Versioning

Every price change **adds a new version** and deactivates the previous one for that currency (e.g. `crm_INR_v2`). Each change bumps `pricingVersion` and appends to a history (last 500 entries; `GET /pricing-versions`). **Existing subscribers keep their price.**

### 18.3 Moving customers to new prices

- `POST /subscriptions/:id/reprice` or `POST /reprice` (all, or filtered by tier/module) schedules a price change effective **≥ 7 days from now** (so the owner is told in time), applied from the first charge on or after that date. The owner gets a notification. The reprice is stored in its own slot, `pendingReprice` (`seatPriceMinor`, `seatVersion`, `tierPrices`, `modulePrices`, `effectiveAt`, `actor`), separate from the customer's `pendingChange`, so a customer can neither cancel it nor overwrite it, and it never overwrites a scheduled downgrade (F01, F02). It is cleared only after it is applied or by `DELETE /subscriptions/:id/reprice` (SuperAdmin). Items not listed in it keep their price.
- The SuperAdmin can also: set a workspace's plan manually (`/workspaces/:id/override`), record a manual payment, change a workspace's billing currency (`PUT /workspaces/:id/currency`), approve held payments (`/payments/:id/approve-review`), issue refunds, view reports (`/reports`, `/pricing-analytics`), the audit log (`/audit-log`), webhook events, and handle sales requests.

---

## 19. Scheduled jobs

Defined in `src/jobs/billingJobs.ts` (timezone Asia/Kolkata). Disable on an instance with `BILLING_JOBS_DISABLED=true`.

| Job | Schedule | What it does |
|---|---|---|
| webhookWorker | every 15 s | lease → apply → retry / dead-letter queued webhooks |
| billingOutbox | every 30 s | render invoice PDF to S3, send owner notifications |
| chargeScheduler | every 15 min | pre-debit notice ≥ 24 h ahead, then charge the mandate |
| activateScheduled | every 15 min | start a booked plan when the current one ends |
| billingReconcile | every 15 min | re-read stuck checkouts / orders / charges / mandates from the gateway |
| renewalWatchdog | hourly :20 | a renewal that couldn't happen → past due |
| periodEnd | hourly :25 | cancelled-at-period-end plans whose time is up → Free |
| prepaidExpiry | hourly :35 | prepaid reminders (30 / 7 / 1 days), term end → 7-day grace |
| extraPurchaseExpiry | hourly :40 | extra purchases: reminders 7 / 1 days, term end → ended |
| cardlessTrialExpiry | hourly :30 | card-less trial over → Free |
| trialEndingReminder | 10:00 IST daily | "first charge in 3 days" / "trial ends in 3 days" |
| dunning | 10:15 IST daily | reminders during grace, expiry after it |

---

## 20. API reference

### 20.1 Public — no login (`/api/v1/pricing`, alias `/api/public/pricing`; rate-limited `PRICING_PUBLIC_RATE_LIMIT`/min per IP, default 60)

| Method | Path | Purpose |
|---|---|---|
| GET | `/config?currency=INR` | everything the calculator renders: seat price & limits, modules, tiers (+ usage), terms, pricing version |
| POST | `/calculate` | price a configuration: itemised lines + every term side by side |
| POST | `/configurations` | save a configuration → `{ configurationId, sessionToken }` |
| GET / PUT | `/configurations/:id` | read (re-priced now) / change; header `X-Pricing-Session` |
| POST | `/sales-requests` | "Talk to sales" (10 per hour per IP) |
| POST | `/events` | anonymous calculator analytics |

**`/calculate` body:**

| Field | Type | Example |
|---|---|---|
| `currency` | `INR` \| `USD` | `"INR"` (default INR) |
| `seats` | integer — PAID seats (the owner's free seat is added on top) | `5` |
| `modules` | string[] | `["crm","hrms"]` |
| `tierCode` | `base`\|`starter`\|`growth`\|`business` | `"base"` (default) |
| `billingType` | `recurring` \| `prepaid` | `"recurring"` |
| `termMonths` | `12` \| `24` \| `36` (prepaid only) | `12` |
| `couponCode` | string | `"SAVE10"` |
| `country` | string (optional; decides GST) | `"India"` |

**Sample request:**
```json
POST /api/v1/pricing/calculate
{ "currency": "INR", "seats": 5, "modules": ["crm","hrms"], "tierCode": "growth",
  "billingType": "prepaid", "termMonths": 12, "couponCode": "SAVE10" }
```
**Response (shape):** `{ currency, pricingVersion, gst, seats, modules, tierCode, quote, lines[{ type: SEAT|MODULE|TIER|DISCOUNT|TAX, key, label, quantity, unitMinor, monthlyMinor, amountMinor }], terms[], coupon{ code, applied, discountMinor, error }, trial }`.

### 20.2 Customer — logged-in owner / Admin (`/api/billing/*`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/plans` | catalogue + trial eligibility + gateways + currency state |
| POST | `/quote` | server-side quote `{ seats, modules, tierCode?, billingType, termMonths?, couponCode?, currency? }` |
| GET | `/payment-methods` | methods per gateway |
| GET | `/entitlement`, `/me`, `/current` | what the workspace can use / plan summary / live + scheduled plan, next charge |
| GET | `/payments` | every payment attempt (status filter, paging) |
| GET | `/status/:id` | poll a checkout (subscription or intent id) |
| GET / PUT | `/details` | billing details for invoices |
| POST | `/subscriptions` | monthly plan: set up mandate (+ trial if eligible) |
| POST | `/free-trial` | card-less trial `{ tierCode?, modules, seats, currency? }` |
| GET | `/configurations/:id` | saved calculator configuration |
| POST | `/configurations/:id/claim` | bind it to this workspace `{ sessionToken }` |
| POST | `/configurations/:id/start-trial` | monthly + trial (with mandate) |
| POST | `/configurations/:id/start-free-trial` | card-less trial |
| POST | `/configurations/:id/checkout` | monthly → mandate, prepaid → order |
| POST | `/verify-subscription` | after mandate authorisation |
| POST | `/orders` | prepaid `{ seats, modules, tierCode, termMonths, gateway, couponCode, type }`; `type: 'pay_now'` pays a past-due plan |
| POST | `/verify-order` | after paying an order |
| GET | `/addons` | add-ons on sale + eligibility + running add-ons |
| POST | `/addons/quote` | price an add-on |
| POST | `/addons/orders` | buy an add-on (`months` for AI / storage / WhatsApp) |
| GET | `/purchases` | the pool: main plan, extra purchases, add-ons, totals |
| GET | `/api/superadmin/billing/workspaces/:id/dashboard` | admin view of the same feed (+ plan facts) |
| POST | `/api/superadmin/billing/workspaces/:id/purchases/:pid/(cancel|reactivate|end)`, `/extras/grant` | admin control of extras (see 11d) |
| GET | `/subscriptions` | dashboard feed: one row per seat / module purchase, metrics, wallets, history |
| POST | `/extra/quote`, `/extra/orders`, `/extra/subscriptions` | price / buy extra seats + modules (prepaid term, or monthly on its own auto-pay) |
| POST | `/purchases/:id/cancel`, `/reactivate`, `/pay-now` | act on one monthly extra purchase |
| POST | `/pay-now` | pay a past-due monthly plan now |
| POST | `/change-plan/preview`, `/change-plan` | preview / apply a change |
| DELETE | `/change-plan` | cancel a scheduled decrease |
| POST | `/cancel-subscription`, `/reactivate` | stop / undo |
| POST | `/payment-method` | re-authorise or move auto-pay |
| GET | `/invoices`, `/invoices/:id/download|pdf|file` | invoices and credit notes |
| POST | `/payments/:id/invoice` | issue a held invoice |
| POST / GET | `/refund-requests` | ask for / list refunds |
| GET | `/referral` | may this workspace enter an affiliate code? |
| POST | `/demo/complete` | demo mode only |

**Monthly checkout sample:**
```json
POST /api/billing/subscriptions
{ "seats": 5, "modules": ["crm","hrms"], "tierCode": "base", "currency": "INR",
  "gateway": "razorpay", "mandateMethod": "upi", "couponCode": "WELCOME20" }
```
Response (201): `{ subscriptionId, status, trial, quote, firstCharge, mandate, checkoutSession }`. Errors: `ALREADY_SUBSCRIBED`, `ALREADY_SCHEDULED`, `CHECKOUT_IN_PROGRESS` (409).

**Add-on quote sample:**
```json
POST /api/billing/addons/quote
{ "resource": "emailCredits", "quantity": 20000 }
→ { "resource":"emailCredits","quantity":20000,"name":"20,000 emails","currency":"INR","gst":true,
    "unitPrice":0.5,"effectiveUnitPrice":0.46875,"grossMinor":1000000,"discountPercent":6.25,
    "discountMinor":62505,"priceMinor":937495,"taxMinor":168749,"totalMinor":1106244,"slabs":[…],
    "carriesOver":true,"validMonths":null }
```

### 20.3 Webhooks

`POST /api/webhooks/payments/:gateway` (and `/:gateway/:accountId`, legacy `/razorpay`). Raw body, signature verified, queued durably.

---

## 21. Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PAYMENTS_MODE` | `test` | `live` for real money |
| `ENFORCE_PLAN_LIMITS` | off | `true` to actually enforce plans/modules/seats (see 13.4) |
| `BILLING_TRIAL_DAYS` | 30 (1–365) | trial length |
| `BILLING_TRIAL_MINUTES` | — | test mode only: trial in minutes, to exercise "day 31" |
| `BILLING_GRACE_DAYS` | 7 (0–60) | grace after a failed payment / ended term |
| `BILLING_MANDATE_MULTIPLIER` | 2 (1–10) | mandate ceiling = this × monthly total |
| `MANDATE_AUTODEBIT_LIMIT_INR` | 15000 | card/UPI auto-debit cap without extra authentication |
| `BILLING_JOBS_DISABLED` | off | `true` on instances that must not run billing jobs |
| `BILLING_TRANSACTIONS` / `MONGO_TRANSACTIONS` | on | set `false` to run the payment finaliser without MongoDB transactions (see 23.10) |
| `BILLING_ALERT_EMAIL` | — | where billing alerts (e.g. payment held for review) go |
| `PRICING_PUBLIC_RATE_LIMIT` | 60 | public calculator requests per minute per IP |
| `RAZORPAY_*`, `CASHFREE_*`, `PAYPAL_*` | — | gateway credentials (+ `PAYPAL_WEBHOOK_ID`, `PAYPAL_PRODUCT_ID`) |
| `PRODUCT_NAME` | Cubigent | brand on checkout / emails |
| `INVOICE_BRAND_NAME` | KeywordsFly | seller name on invoices |
| `APP_URL` / `PUBLIC_APP_URL` / `CLIENT_URL` | — | app URL (also drives demo-mode detection) |
| `API_PUBLIC_URL` | `http://localhost:8000` | public API URL for webhooks |
| `DEMO_PAYMENTS`, `DEMO_PAYMENT_HOSTS`, `DEMO_PAYMENT_GATEWAYS` | auto by host | demo (fake) payments |
| `PARTNER_BILLING_WEBHOOK_SECRET` | — | affiliate partner events |

---

## 22. Error codes

| Group | Codes |
|---|---|
| Seats | `SEATS_REQUIRED`, `SEATS_BELOW_MINIMUM`, `SEATS_ABOVE_MAXIMUM` (→ sales), `SEATS_BELOW_TEAM_SIZE`, `SEAT_PRICE_NOT_SET`, `SEAT_LIMIT_REACHED` |
| Modules / tier | `MODULES_REQUIRED`, `UNKNOWN_MODULE`, `MODULE_NOT_AVAILABLE`, `MODULE_PRICE_NOT_SET`, `TIER_NOT_PURCHASABLE`, `PRICE_NOT_AVAILABLE`, `BASE_TIER_FREE` |
| Term / amount | `INVALID_TERM`, `AMOUNT_TOO_SMALL`, `INVALID_CURRENCY`, `CURRENCY_LOCKED` |
| Checkout state | `ALREADY_SUBSCRIBED`, `ALREADY_SCHEDULED`, `CHECKOUT_IN_PROGRESS`, `TRIAL_NOT_AVAILABLE`, `TRIAL_MONTHLY_ONLY`, `BILLING_DETAILS_INCOMPLETE`, `GATEWAY_NOT_AVAILABLE`, `NO_GATEWAY`, `CONFIGURATION_NOT_FOUND`, `CONFIGURATION_LOCKED` |
| Coupons | see 5.4 |
| Credits (F12) | `INSUFFICIENT_CREDITS` (402) |
| Add-ons | `ADDON_NOT_AVAILABLE`, `ADDON_PRICE_NOT_SET`, `ADDON_QUANTITY_INVALID`, `NO_ACTIVE_PLAN`, `TRIAL_RUNNING`, `PAYMENT_DUE`, `PLAN_ENDING`, `PACK_NOT_FOUND` |
| Plan change / cancel | `NO_SCHEDULED_CHANGE`, `NO_CHANGE`, `DOWNGRADE_BLOCKED`, `PREPAID_NO_RENEWAL`, `MANUAL_BILLING`, `NOT_CANCELLED`, `SWITCHED_TO_PREPAID` |
| Payments | `SIGNATURE_INVALID`, `ORDER_MISMATCH`, `NOT_REFUNDABLE`, `INVALID_REFUND_AMOUNT`, `PARTIAL_REFUND_UNSUPPORTED`, `REQUEST_OPEN`, `INVOICE_NOT_READY` |
| Gating (403 / 503) | `MODULE_NOT_IN_PLAN`, `FEATURE_NOT_IN_PLAN`, `SUBSCRIPTION_EXPIRED`, `ENTITLEMENT_UNAVAILABLE` |
| Referral | `REFERRAL_CODE_INVALID`, `REFERRAL_UNAVAILABLE` |

Errors are returned as `{ code, message, ...details }`.

---

## 23. Things to know / watch out for

1. **No prices ship in code.** Until the SuperAdmin sets a seat price, module prices and (optionally) tier prices per currency, nothing can be bought: you get `SEAT_PRICE_NOT_SET` / `MODULE_PRICE_NOT_SET`. Add-ons are off until priced and switched on.
2. **Enforcement is off by default** (`ENFORCE_PLAN_LIMITS`). Plans are reported but not blocked. Read 13.4 before turning it on.
3. **Docs drift:** the README says the billing frontend checkout is "not built", but `crm-front` already has the plan builder, `/billing/checkout`, `/billing/return`, add-on modal, seat panel and sales-request modal, and `crm-admin` has the Pricing and Coupons screens. Also, the Swagger comment on `POST /api/billing/addons/orders` still says `packCode` is required; the current flow is `{ resource, quantity, gateway }` (the old `packCode` still works). The files `BILLING_V3_PRICING.md`, `BILLING_V2_PLAN.md`, `COUPONS_PLAN.md`, `HANDOVER_coupons.md` are referenced in code comments but were **not** in the uploaded zips.
4. **Rate limits are in-memory per process** (including the coupon-guessing guard). If you run several backend instances, move them to Redis.
5. **Taxes:** the code itself says "confirm treatment with the CA before go-live" (GST and the LUT for exports).
6. **Currency lock:** once the first plan starts, the workspace can't switch INR ↔ USD without the SuperAdmin. An abandoned checkout does not lock it.
7. **Downgrades never refund**, and removing a module on an upgrade stops it immediately with no credit for the rest of the period — make sure the UI says so.
8. **Add-on emails vs plan emails:** purchased emails sit in a carry-over balance and are intentionally excluded from the tier's monthly limit; AI / storage / WhatsApp add-ons vanish after 1 month.
9. **Old subscriptions (v1 / v2 / legacy)** may have no seat block or module list. They keep the old behaviour (all live modules, tier seat limit) until they change plan, at which point they are converted to seat-based pricing.
10. **MongoDB transactions:** the payment finaliser runs in a transaction on Atlas / any replica set. On a standalone local `mongod` it falls back to running without one (logged once). It stays idempotent there because it claims the payment row first and the reconcile job finishes anything left half-applied. `BILLING_TRANSACTIONS=false` (or `MONGO_TRANSACTIONS=false`) forces the fallback.
11. **Prepaid record (F11).** `purchase` keeps the original gross, tax and total; `adjustments` lists each paid change with its payment id and amount. Total paid for a term = purchase + adjustments. Revenue reports add up real payments, so they already agree.
12. **Open decisions.** F16 (module and tier prices are flat whether the workspace has 1 seat or 500) is a product decision; no code changed. The maximum combined discount (F17) is 100 = no cap until a number is chosen. Review the add-on slab percentages (F09).

## Before release

1. `npm test`, then run `scripts/migrate-billing-faults.ts --dry-run` on a **copy** of production data, then without `--dry-run`.
2. Check F03 in the PayPal sandbox. Give finance the output of `scripts/export-affected-invoices.ts` (F08).
3. Confirm `ENFORCE_PLAN_LIMITS=true` in the release environment before switching the AI and WhatsApp add-ons on.


> **Free owner seat (handover D01):** exactly one permanent, zero-price owner seat per workspace, on top of the paid seats. Capacity = paid seats + 1 + extras. Downgrade, set-plan and checkout checks compare people holding a seat with paid seats + 1. When all paid plans end, the limit falls back to the owner alone. Not yet built: seat *assignment* records (FREE_OWNER vs PAID) and atomic transfer of the free seat on ownership transfer — the limit is enforced by count, as before.
