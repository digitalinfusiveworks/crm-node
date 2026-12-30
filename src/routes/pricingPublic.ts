import { Router } from 'express';
import { rateLimit } from '../middleware/rateLimit';
import {
  pricingConfig, pricingCalculate, pricingCreateConfiguration, pricingGetConfiguration, pricingUpdateConfiguration,
  pricingSalesRequest, pricingEvent,
} from '../controllers/pricingPublic';

// Mounted at /api/v1/pricing (alias /api/public/pricing) BEFORE helmet in
// index.ts, with open CORS: the "Build your plan" calculator runs on the
// marketing site without login. Rate limited per IP
// (PRICING_PUBLIC_RATE_LIMIT per minute, default 60). Nothing here can buy
// anything — checkout from a configuration needs a logged-in owner/Admin
// (/api/billing/configurations/:id/…).

const router = Router();

const perMinute = (() => {
  const n = Number(process.env.PRICING_PUBLIC_RATE_LIMIT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 60;
})();
const limiter = rateLimit({ windowMs: 60_000, max: perMinute, code: 'RATE_LIMITED', message: 'Too many requests — please wait a moment and try again.' });
// Requests carrying a coupon code get a much tighter budget (no brute-forcing codes).
const couponCheck = rateLimit({ windowMs: 60 * 60_000, max: 20, code: 'RATE_LIMITED', message: 'Too many coupon attempts — please try again later.' });
const couponLimiter: typeof couponCheck = async (req, res, next) => { if (req.body?.couponCode) await couponCheck(req, res, next); else next(); };
const salesLimiter = rateLimit({ windowMs: 60 * 60_000, max: 10, code: 'RATE_LIMITED', message: 'Too many requests — please try again later or email us.' });

/**
 * @swagger
 * tags:
 *   name: Pricing (public)
 *   description: |
 *     "Build your plan" calculator — no login. A plan = SEATS (paid seats × seat price; the owner's seat is free and on top)
 *     + MODULES (flat per workspace, at least one) + a usage TIER (Base is ₹0 and included).
 *     All amounts are minor units (paise / cents), GST-exclusive unless named total/tax.
 *     Errors: `{ code, message, ...details }`.
 */

/**
 * @swagger
 * /api/v1/pricing/config:
 *   get:
 *     summary: Everything the calculator renders — seat price & limits, modules, usage tiers, terms, pricing version
 *     tags: [Pricing (public)]
 *     parameters:
 *       - { in: query, name: currency, schema: { type: string, enum: [INR, USD], default: INR } }
 *     responses:
 *       200: { description: "{ currency, currencies[], defaultCurrency, pricingVersion, seat { monthlyMinor, minSeats, maxSeats }, tiers[] { code, name, isBase, monthlyMinor, usage { aiCredits, emailCredits, storageBytes, whatsappCredits } }, modules[] { key, name, availability, purchasable, monthlyMinor }, terms[], rules, gstNote }" }
 *       429: { description: RATE_LIMITED }
 */
router.get('/config', limiter, pricingConfig);

/**
 * @swagger
 * /api/v1/pricing/calculate:
 *   post:
 *     summary: Price a configuration (itemised lines + every term side by side)
 *     tags: [Pricing (public)]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [seats, modules]
 *             properties:
 *               currency:    { type: string, enum: [INR, USD], default: INR }
 *               seats:       { type: integer, example: 5, description: 'Owner included' }
 *               modules:     { type: array, items: { type: string }, example: [crm, hrms] }
 *               tierCode:    { type: string, enum: [base, starter, growth, business], default: base }
 *               billingType: { type: string, enum: [recurring, prepaid], default: recurring }
 *               termMonths:  { type: integer, enum: [12, 24, 36], description: 'prepaid only' }
 *               couponCode:  { type: string }
 *               country:     { type: string, description: 'Optional — decides GST (India = 18%). Unknown: INR = GST, USD = none.' }
 *     responses:
 *       200: { description: "{ currency, pricingVersion, gst, seats, modules, tierCode, quote, lines[] { type: SEAT|MODULE|TIER|DISCOUNT|TAX, key, label, quantity, unitMinor, monthlyMinor, amountMinor }, terms[], coupon { code, applied, discountMinor, error }, trial }. An unusable coupon never fails the call: coupon.error = COUPON_NOT_APPLICABLE (anonymous) and the price is shown without it. Requests with a coupon are limited to 20 per hour per IP." }
 *       422: { description: "SEATS_REQUIRED | SEATS_BELOW_MINIMUM | SEATS_ABOVE_MAXIMUM (salesContact) | MODULES_REQUIRED | UNKNOWN_MODULE | MODULE_NOT_AVAILABLE | MODULE_PRICE_NOT_SET | SEAT_PRICE_NOT_SET | TIER_NOT_PURCHASABLE | PRICE_NOT_AVAILABLE | INVALID_TERM" }
 */
router.post('/calculate', limiter, couponLimiter, pricingCalculate);

/**
 * @swagger
 * /api/v1/pricing/configurations:
 *   post:
 *     summary: Save a configuration (to continue at signup / checkout). Returns a one-time sessionToken — keep it in the browser.
 *     tags: [Pricing (public)]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: Same body as /calculate, plus optional source { utmSource, utmMedium, utmCampaign, referrer, landingPath }
 *     responses:
 *       201: { description: "{ configurationId, sessionToken, status, currency, seats, modules, tierCode, billingType, termMonths, couponCode, expiresAt, calculation }" }
 */
router.post('/configurations', limiter, couponLimiter, pricingCreateConfiguration);

/**
 * @swagger
 * /api/v1/pricing/configurations/{id}:
 *   get:
 *     summary: A saved configuration, re-priced now (priceChanged = prices moved since it was saved)
 *     tags: [Pricing (public)]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: header, name: X-Pricing-Session, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ configurationId, status, …, priceChanged, calculation }" }
 *       404: { description: "CONFIGURATION_NOT_FOUND (also after it was claimed by a workspace — use /api/billing/configurations/:id then)" }
 *   put:
 *     summary: Change a saved configuration (any calculator field); extends its expiry
 *     tags: [Pricing (public)]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: header, name: X-Pricing-Session, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Updated configuration + calculation }
 *       409: { description: CONFIGURATION_LOCKED (a checkout already started from it) }
 */
router.get('/configurations/:id', limiter, pricingGetConfiguration);
router.put('/configurations/:id', limiter, couponLimiter, pricingUpdateConfiguration);

/**
 * @swagger
 * /api/v1/pricing/sales-requests:
 *   post:
 *     summary: Talk to sales (e.g. more seats than the self-serve maximum)
 *     tags: [Pricing (public)]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email]
 *             properties:
 *               name: { type: string }
 *               email: { type: string }
 *               phone: { type: string }
 *               company: { type: string }
 *               seats: { type: integer }
 *               modules: { type: array, items: { type: string } }
 *               currency: { type: string }
 *               message: { type: string }
 *               configurationId: { type: string }
 *     responses:
 *       201: { description: "{ id, status: 'new' }" }
 *       429: { description: RATE_LIMITED (10 per hour per IP) }
 */
router.post('/sales-requests', limiter, salesLimiter, pricingSalesRequest);

/**
 * @swagger
 * /api/v1/pricing/events:
 *   post:
 *     summary: Calculator analytics event (anonymous)
 *     tags: [Pricing (public)]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type]
 *             properties:
 *               type: { type: string, enum: [calculator_viewed, currency_changed, seats_changed, module_toggled, tier_selected, term_selected, coupon_applied, coupon_rejected, configuration_saved, signup_started, checkout_started, trial_started, sales_contact_opened, sales_request_submitted] }
 *               sessionId: { type: string, description: 'Random id per visit, generated by the page' }
 *               configurationId: { type: string }
 *               data: { type: object, description: '≤ 12 primitive fields, no personal data' }
 *     responses: { 202: { description: Stored } }
 */
router.post('/events', limiter, pricingEvent);

export default router;
