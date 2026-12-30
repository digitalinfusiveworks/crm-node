import { Router } from 'express';
import { requireSuperAdmin } from '../middleware/auth';
import { requireAdminPermission } from '../middleware/adminAccess';
import {
  saListPlans, saUpdatePlan, saCreatePlan, saDeletePlan, saAddPrice, saListGateways, saUpdateGateway, saGetSellerProfile, saUpdateSellerProfile,
  saListSubscriptions, saGetWorkspaceBilling, saOverride, saRecordManualPayment, saSetBillingCurrency,
  saListPayments, saRefund, saIssuePendingInvoices, saInvoicePdf, saListWebhookEvents, saReplayWebhookEvent,
  saReports, saAuditLog, saSetPlanPrice, saListModules, saUpdateModule, saSetModulePrice, saApproveReview, saListRefundRequests, saApproveRefundRequest, saRejectRefundRequest,
  saRepriceSubscription, saCancelReprice, saRepriceAll, saGetPricingSettings, saUpdatePricingSettings, saAddTerm, saRemoveTerm, saGetFreeTrial, saGetGlobalModules, saSetGlobalModules, saGlobalModuleHistory, saUpdateFreeTrial, saGetCalculatorPage, saUpdateCalculatorPage, saSetSeatPrice, saPricingVersions,
  saListSalesRequests, saUpdateSalesRequest, saPricingAnalytics, saWorkspaceDashboard, saPurchaseAction, saGrantExtra,
} from '../controllers/superadminBilling';
import { saListAddOnPricing, saUpdateAddOnPricing } from '../controllers/superadminAddOns';
import {
  saListCoupons, saGetCoupon, saCreateCoupon, saUpdateCoupon, saDeleteCoupon, saCouponRedemptions,
  saReleaseRedemption, saRecountCoupon, saCheckCouponCode,
} from '../controllers/superadminCoupons';

/** Mounted at /api/superadmin/billing — the crm-admin billing console. Every write is audit-logged. */
const router = Router();

/**
 * @swagger
 * /api/superadmin/billing/plans:
 *   get:
 *     summary: All tiers (incl. hidden Enterprise) with their quotas and monthly price versions, plus the paid features and their modules
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ plans, featureKeys }' }
 */
router.get('/plans', requireAdminPermission('pricing', 'read'), saListPlans);

/**
 * @swagger
 * /api/superadmin/billing/plans/{code}:
 *   put:
 *     summary: "Edit a plan / usage tier — name, visibility, trial days, limits (usage: aiCredits, emailCredits, storageBytes, whatsappCredits — the Base tier's are what every trial gets) or features. Changing limits bumps the pricing version. Prices are added as new versions instead. Paid workspaces' seats come from what they bought, not limits.seats."
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string, enum: [free, base, starter, growth, business, enterprise] } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               isPublic: { type: boolean }
 *               trialDays: { type: integer }
 *               limits: { type: object, description: 'seats, storageBytes, emailCredits, whatsappCredits, aiCredits, maxProjects, maxActiveTasks, maxDealPipelines, maxForms (number or null = unlimited), timeTracking, exportEnabled' }
 *               features: { type: array, items: { type: string } }
 *     responses:
 *       200: { description: Updated plan }
 */
router.put('/plans/:code', requireAdminPermission('pricing', 'update'), saUpdatePlan);

/**
 * @swagger
 * /api/superadmin/billing/plans:
 *   post:
 *     summary: "Create a usage tier — a name, its usage (AI credits, emails, storage in bytes, WhatsApp), an optional monthly price per currency and an offer discount %. Appears on the pricing page once it has a price in a currency."
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, limits]
 *             properties:
 *               name: { type: string, example: Scale }
 *               code: { type: string, example: scale, description: 'optional; defaults to the name as a slug' }
 *               description: { type: string }
 *               limits: { type: object, description: 'aiCredits, emailCredits, storageBytes, whatsappCredits (required) + the other quotas' }
 *               prices: { type: object, description: '{ INR?: minor units per month, USD?: … }' }
 *               discountPercent: { type: number, example: 20 }
 *               trialDays: { type: integer, example: 30 }
 *     responses:
 *       201: { description: The new tier }
 */
router.post('/plans', requireAdminPermission('pricing', 'update'), saCreatePlan);

/**
 * @swagger
 * /api/superadmin/billing/plans/{code}:
 *   delete:
 *     summary: "Delete a tier you created. Built-in tiers can't be deleted; a tier customers have bought is hidden from sale instead."
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ deleted } or { hidden }' }
 */
router.delete('/plans/:code', requireAdminPermission('pricing', 'update'), saDeletePlan);

/**
 * @swagger
 * /api/superadmin/billing/plans/{code}/prices:
 *   put:
 *     summary: "Set a usage tier's MONTHLY price (GST-exclusive, flat per workspace, on top of seats + modules) — a new version; bumps the pricing version. The Base tier is always free (422 BASE_TIER_FREE). Existing subscribers keep their price until repriced."
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string, enum: [starter, growth, business] } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currency, monthlyMinor]
 *             properties:
 *               currency: { type: string, enum: [INR, USD] }
 *               monthlyMinor: { type: integer, example: 249900, description: 'paise / cents per month, GST-exclusive' }
 *     responses:
 *       201: { description: Plan with the new price }
 *   post:
 *     summary: Same as PUT (kept for older clients; `amountMinor` accepted, interval must be month)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: Plan with the new price }
 */
router.put('/plans/:code/prices', requireAdminPermission('pricing', 'update'), saSetPlanPrice);
router.post('/plans/:code/prices', requireAdminPermission('pricing', 'update'), saAddPrice);

/**
 * @swagger
 * /api/superadmin/billing/modules:
 *   get:
 *     summary: Sellable modules with their monthly price versions and the API paths each covers
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ modules[], definitions[] }' }
 */
router.get('/modules', requireAdminPermission('pricing', 'read'), saListModules);

/**
 * @swagger
 * /api/superadmin/billing/modules/{key}:
 *   put:
 *     summary: Edit a module's name, description, availability (live / coming_soon), order or on/off
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: key, required: true, schema: { type: string, enum: [crm, marketing, support, projects, hrms, finance, clients, meetings] } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               availability: { type: string, enum: [live, coming_soon] }
 *               isActive: { type: boolean }
 *               sortOrder: { type: integer }
 *     responses:
 *       200: { description: Updated module }
 */
router.put('/modules/:key', requireAdminPermission('pricing', 'update'), saUpdateModule);

/**
 * @swagger
 * /api/superadmin/billing/modules/{key}/prices:
 *   put:
 *     summary: "Set a module's MONTHLY price (GST-exclusive) — a new version, SuperAdmin only"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: key, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currency, monthlyMinor]
 *             properties:
 *               currency: { type: string, enum: [INR, USD] }
 *               monthlyMinor: { type: integer, example: 99900 }
 *     responses:
 *       201: { description: Module with the new price }
 */
router.put('/modules/:key/prices', requireAdminPermission('pricing', 'update'), saSetModulePrice);

/**
 * @swagger
 * /api/superadmin/billing/pricing-settings:
 *   get:
 *     summary: "Pricing v3 settings — seat prices (all versions), min / max seats, configuration TTL, current pricing version + recent history"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ settings: { seatPrices[], minSeats, maxSeats, configurationTtlDays, pricingVersion, versionHistory[] } }' }
 *   put:
 *     summary: Change min / max seats (bumps the pricing version) or how long saved calculator configurations live
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               minSeats: { type: integer, example: 1 }
 *               maxSeats: { type: integer, example: 500 }
 *               configurationTtlDays: { type: integer, example: 7 }
 *     responses:
 *       200: { description: '{ settings, pricingVersion? }' }
 */
router.get('/pricing-settings', requireAdminPermission('pricing', 'read'), saGetPricingSettings);
router.put('/pricing-settings', requireAdminPermission('pricing', 'update'), saUpdatePricingSettings);
router.get('/global-modules', requireAdminPermission('pricing', 'read'), saGetGlobalModules);
router.put('/global-modules', requireAdminPermission('pricing', 'update'), saSetGlobalModules);
router.get('/global-modules/history', requireAdminPermission('pricing', 'read'), saGlobalModuleHistory);
router.get('/pricing-settings/free-trial', requireAdminPermission('pricing', 'read'), saGetFreeTrial);
router.put('/pricing-settings/free-trial', requireAdminPermission('pricing', 'update'), saUpdateFreeTrial);
router.post('/pricing-settings/terms', requireAdminPermission('pricing', 'update'), saAddTerm);
router.delete('/pricing-settings/terms/:months', requireAdminPermission('pricing', 'update'), saRemoveTerm);

/**
 * @swagger
 * /api/superadmin/billing/pricing-settings/calculator-page:
 *   get:
 *     summary: Opening seat count and ready-made plans shown on /pricing-calculator
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses: { 200: { description: '{ page, isDefault, limits }' } }
 *   put:
 *     summary: Save them (presentation only — not a price change)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               defaultSeats: { type: integer, example: 10 }
 *               bundles:
 *                 type: array
 *                 items: { type: object, properties: { id: { type: string }, name: { type: string }, description: { type: string }, seats: { type: integer }, modules: { type: array, items: { type: string } }, popular: { type: boolean } } }
 *     responses: { 200: { description: '{ page }' }, 400: { description: '{ message, field }' } }
 */
router.get('/pricing-settings/calculator-page', requireAdminPermission('pricing', 'read'), saGetCalculatorPage);
router.put('/pricing-settings/calculator-page', requireAdminPermission('pricing', 'update'), saUpdateCalculatorPage);

/**
 * @swagger
 * /api/superadmin/billing/pricing-settings/seat-prices:
 *   put:
 *     summary: "Set the per-seat MONTHLY price (GST-exclusive) — a new version for that currency; bumps the pricing version. Existing subscribers keep their price until repriced."
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currency, monthlyMinor]
 *             properties:
 *               currency: { type: string, enum: [INR, USD] }
 *               monthlyMinor: { type: integer, example: 49900 }
 *     responses:
 *       201: { description: '{ seatPrices[], pricingVersion }' }
 */
router.put('/pricing-settings/seat-prices', requireAdminPermission('pricing', 'update'), saSetSeatPrice);

/**
 * @swagger
 * /api/superadmin/billing/addon-pricing:
 *   get:
 *     summary: "Usage add-ons (emails, AI credits, storage, WhatsApp): on sale or not, slider range, the price of ONE unit per currency, quantity-range discounts and whether GST is added"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ demoPayments, resources[] { resource, label, unitSingular, isActive, gstApplicable, minQty, maxQty, stepQty, unitPrices { INR, USD }, discounts[] { fromQty, toQty, percent } } }' }
 */
router.get('/addon-pricing', requireAdminPermission('pricing', 'read'), saListAddOnPricing);

/**
 * @swagger
 * /api/superadmin/billing/addon-pricing/{resource}:
 *   put:
 *     summary: "Set an add-on's range, the price of ONE unit (major units, GST-exclusive) per currency, discount % per quantity range, and whether GST is added on top; or switch it on / off. A null price takes it off sale in that currency."
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: resource, required: true, schema: { type: string, enum: [emailCredits, aiCredits, storageBytes, whatsappCredits] } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               isActive: { type: boolean }
 *               gstApplicable: { type: boolean }
 *               minQty: { type: integer }
 *               maxQty: { type: integer }
 *               stepQty: { type: integer }
 *               unitPrices: { type: object, description: '{ INR: 0.5, USD: 0.01 }' }
 *               discounts: { type: array, description: '[{ fromQty: 1, toQty: 1000, percent: 5 }, { fromQty: 1000, toQty: 2000, percent: 10 }]', items: { type: object } }
 *     responses:
 *       200: { description: '{ resource }' }
 *       422: { description: PRICE_REQUIRED }
 */
router.put('/addon-pricing/:resource', requireAdminPermission('pricing', 'update'), saUpdateAddOnPricing);

/**
 * @swagger
 * /api/superadmin/billing/pricing-versions:
 *   get:
 *     summary: "Pricing version history ('YYYY.MM.N') — every seat / module / tier price or tier-usage change"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ current, history[] { version, at, actor, change } }' }
 */
router.get('/pricing-versions', requireAdminPermission('pricing', 'read'), saPricingVersions);

/**
 * @swagger
 * /api/superadmin/billing/sales-requests:
 *   get:
 *     summary: '"Talk to sales" requests from the public calculator'
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [new, contacted, qualified, won, lost] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: '{ salesRequests[], total, page, limit }' }
 */
router.get('/sales-requests', requireAdminPermission('salesRequests', 'read'), saListSalesRequests);

/**
 * @swagger
 * /api/superadmin/billing/sales-requests/{id}:
 *   patch:
 *     summary: Update a sales request's status / notes
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status: { type: string, enum: [new, contacted, qualified, won, lost] }
 *               notes: { type: string }
 *     responses:
 *       200: { description: '{ salesRequest }' }
 */
router.patch('/sales-requests/:id', requireAdminPermission('salesRequests', 'update'), saUpdateSalesRequest);

/**
 * @swagger
 * /api/superadmin/billing/pricing-analytics:
 *   get:
 *     summary: Calculator funnel — events by type, saved configurations by status, sales requests, subscriptions started from the calculator
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *     responses:
 *       200: { description: '{ from, to, events{}, configurations{}, salesRequests, subscriptionsFromCalculator }' }
 */
router.get('/pricing-analytics', requireAdminPermission('pricing', 'read'), saPricingAnalytics);

/**
 * @swagger
 * components:
 *   schemas:
 *     Coupon:
 *       type: object
 *       properties:
 *         _id: { type: string }
 *         code: { type: string, example: DIWALI20 }
 *         description: { type: string, example: '20% off your first purchase' }
 *         type: { type: string, enum: [percent, fixed] }
 *         value: { type: integer, description: 'percent 1–100, or minor units (paise / cents) for fixed' }
 *         currency: { type: string, enum: [INR, USD], nullable: true, description: required for fixed }
 *         appliesTo: { type: string, enum: [prepaid, monthly, both] }
 *         isActive: { type: boolean }
 *         validFrom: { type: string, format: date-time, nullable: true }
 *         validUntil: { type: string, format: date-time, nullable: true }
 *         maxRedemptions: { type: integer, nullable: true, description: 'across all workspaces; null = unlimited' }
 *         redemptionCount: { type: integer, description: uses that ended in a captured payment }
 *         heldCount: { type: integer, description: uses held by open checkouts / monthly plans waiting for their first charge }
 *         state: { type: string, enum: [active, inactive, scheduled, expired, exhausted] }
 *         label: { type: string, example: '20% off' }
 *         remaining: { type: integer, nullable: true }
 *         termsLocked: { type: boolean, description: 'code / type / value / currency / appliesTo can no longer change' }
 *         totals:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               currency: { type: string }
 *               discountMinor: { type: integer }
 *               receivedMinor: { type: integer, description: 'amount received incl. GST on the discounted payments' }
 *               payments: { type: integer }
 *     CouponInput:
 *       type: object
 *       properties:
 *         code: { type: string, description: '3–32 letters, digits, - or _ (stored upper-case)' }
 *         description: { type: string }
 *         type: { type: string, enum: [percent, fixed] }
 *         value: { type: integer }
 *         currency: { type: string, enum: [INR, USD], nullable: true }
 *         appliesTo: { type: string, enum: [prepaid, monthly, both] }
 *         validFrom: { type: string, format: date-time, nullable: true }
 *         validUntil: { type: string, format: date-time, nullable: true }
 *         maxRedemptions: { type: integer, nullable: true }
 *         isActive: { type: boolean }
 */

/**
 * @swagger
 * /api/superadmin/billing/coupons:
 *   get:
 *     summary: Coupons, newest first, with usage and money totals
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string }, description: code or description }
 *       - { in: query, name: state, schema: { type: string, enum: [active, inactive, scheduled, expired, exhausted] } }
 *       - { in: query, name: appliesTo, schema: { type: string, enum: [prepaid, monthly, both] } }
 *       - { in: query, name: type, schema: { type: string, enum: [percent, fixed] } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25, maximum: 100 } }
 *     responses:
 *       200: { description: '{ coupons: Coupon[], total, page, limit, pages, summary }' }
 *   post:
 *     summary: "Create a coupon — one-time: prepaid, monthly or both; once per workspace; percent or fixed off the total before GST (monthly: off the first paid month)"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             allOf: [{ $ref: '#/components/schemas/CouponInput' }]
 *             required: [code, type, value]
 *     responses:
 *       201: { description: '{ coupon: Coupon }' }
 *       400: { description: 'INVALID_COUPON — { field, message }' }
 *       409: { description: COUPON_EXISTS }
 */
router.get('/coupons', requireAdminPermission('coupons', 'read'), saListCoupons);
router.post('/coupons', requireAdminPermission('coupons', 'write'), saCreateCoupon);

/**
 * @swagger
 * /api/superadmin/billing/coupons/check-code:
 *   get:
 *     summary: Is a coupon code still free?
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ code, available }' }
 */
router.get('/coupons/check-code', requireAdminPermission('coupons', 'read'), saCheckCouponCode);

/**
 * @swagger
 * /api/superadmin/billing/coupons/redemptions/{redemptionId}/release:
 *   post:
 *     summary: Give a stuck reservation back (abandoned checkout, support case). A monthly plan still waiting for its first charge loses the discount.
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: redemptionId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { reason: { type: string } } }
 *     responses:
 *       200: { description: '{ released: true }' }
 *       409: { description: NOT_RESERVED }
 */
router.post('/coupons/redemptions/:redemptionId/release', requireAdminPermission('coupons', 'update'), saReleaseRedemption);

/**
 * @swagger
 * /api/superadmin/billing/coupons/{id}:
 *   get:
 *     summary: One coupon with redemption counts by status and money totals
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ coupon: Coupon, counts: { reserved, redeemed, released } }' }
 *   put:
 *     summary: Edit a coupon. Once any workspace reserved or used it, only description, isActive, validFrom, validUntil and maxRedemptions can change.
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/CouponInput' }
 *     responses:
 *       200: { description: '{ coupon: Coupon }' }
 *       400: { description: 'INVALID_COUPON — { field, message } (incl. a usage limit below uses already taken)' }
 *       409: { description: 'COUPON_TERMS_LOCKED — { fields[] } · COUPON_EXISTS' }
 *   delete:
 *     summary: Delete a coupon nobody has ever reserved (otherwise deactivate it)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ deleted: true }' }
 *       409: { description: COUPON_HAS_HISTORY }
 */
router.get('/coupons/:id', requireAdminPermission('coupons', 'read'), saGetCoupon);
router.put('/coupons/:id', requireAdminPermission('coupons', 'update'), saUpdateCoupon);
router.delete('/coupons/:id', requireAdminPermission('coupons', 'delete'), saDeleteCoupon);

/**
 * @swagger
 * /api/superadmin/billing/coupons/{id}/redemptions:
 *   get:
 *     summary: Which workspaces reserved / used / released a coupon (paged, or CSV with format=csv)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [reserved, redeemed, released] } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 25, maximum: 100 } }
 *       - { in: query, name: format, schema: { type: string, enum: [csv] } }
 *     responses:
 *       200: { description: '{ items[], total, page, limit, pages } — each item with workspaceId (name, email, company) and billingPaymentId (amount, discount, paidAt)' }
 */
router.get('/coupons/:id/redemptions', requireAdminPermission('coupons', 'read'), saCouponRedemptions);

/**
 * @swagger
 * /api/superadmin/billing/coupons/{id}/recount:
 *   post:
 *     summary: Rebuild a coupon's held / used counters from its redemption rows (repair)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ heldCount, redemptionCount }' }
 */
router.post('/coupons/:id/recount', requireAdminPermission('coupons', 'update'), saRecountCoupon);

/**
 * @swagger
 * /api/superadmin/billing/refund-requests:
 *   get:
 *     summary: Refund requests from workspace owners / Admins (filter status, workspaceId)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ items[] }' }
 */
router.get('/refund-requests', requireSuperAdmin, saListRefundRequests);

/**
 * @swagger
 * /api/superadmin/billing/refund-requests/{id}/approve:
 *   post:
 *     summary: Approve and refund (gateway refund → credit note → invoice status → partner event)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               amountMinor: { type: integer, description: override the requested amount }
 *               endAccess: { type: string, enum: [no, now, period_end] }
 *               note: { type: string }
 *     responses:
 *       200: { description: '{ request, refund }' }
 */
router.post('/refund-requests/:id/approve', requireSuperAdmin, saApproveRefundRequest);

/**
 * @swagger
 * /api/superadmin/billing/refund-requests/{id}/reject:
 *   post:
 *     summary: Decline a refund request (the note is shown to the customer)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [note], properties: { note: { type: string } } }
 *     responses:
 *       200: { description: '{ request }' }
 */
router.post('/refund-requests/:id/reject', requireSuperAdmin, saRejectRefundRequest);

/**
 * @swagger
 * /api/superadmin/billing/payments/{id}/approve-review:
 *   post:
 *     summary: Apply a payment that was held for review (amount / currency / order didn't match what we expected)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ applied }' }
 */
router.post('/payments/:id/approve-review', requireSuperAdmin, saApproveReview);

/**
 * @swagger
 * /api/superadmin/billing/subscriptions/{id}/reprice:
 *   post:
 *     summary: "Move a monthly subscription to current prices from its first charge ≥ noticeDays (min 7) away; the owner is notified"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { noticeDays: { type: integer, minimum: 7 } } }
 *     responses:
 *       200: { description: '{ changed, effectiveAt, monthlyMinor }' }
 */
router.post('/subscriptions/:id/reprice', requireSuperAdmin, saRepriceSubscription);

/**
 * @swagger
 * /api/superadmin/billing/subscriptions/{id}/reprice:
 *   delete:
 *     summary: "Withdraw a scheduled reprice (customers cannot cancel one — only a SuperAdmin can)"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ ok }' }
 *       404: { description: NO_SCHEDULED_REPRICE }
 */
router.delete('/subscriptions/:id/reprice', requireSuperAdmin, saCancelReprice);

/**
 * @swagger
 * /api/superadmin/billing/reprice:
 *   post:
 *     summary: Move every live monthly subscription (optionally only one tier / module) to current prices
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               tierCode: { type: string }
 *               moduleKey: { type: string }
 *               noticeDays: { type: integer, minimum: 7 }
 *     responses:
 *       200: { description: '{ matched, changed }' }
 */
router.post('/reprice', requireSuperAdmin, saRepriceAll);

/**
 * @swagger
 * /api/superadmin/billing/gateways:
 *   get:
 *     summary: Gateways with configured / enabled / default / health status for the current PAYMENTS_MODE
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ mode, gateways[] }' }
 */
router.get('/gateways', requireSuperAdmin, saListGateways);

/**
 * @swagger
 * /api/superadmin/billing/gateways/{gateway}:
 *   put:
 *     summary: Enable / disable a gateway at checkout, make it the default, rename it, or clear its circuit breaker
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: gateway, required: true, schema: { type: string, enum: [razorpay, cashfree, paypal] } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               enabled: { type: boolean }
 *               isDefault: { type: boolean }
 *               displayName: { type: string }
 *               resetHealth: { type: boolean }
 *     responses:
 *       200: { description: Updated config }
 */
router.put('/gateways/:gateway', requireSuperAdmin, saUpdateGateway);

/**
 * @swagger
 * /api/superadmin/billing/seller-profile:
 *   get:
 *     summary: KeywordsFly's seller details printed on GST invoices, and which required fields are still missing
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ profile, missing[], missingForExports[] }' }
 *   put:
 *     summary: Update seller details (legal name, GSTIN, PAN, address, state code, SAC, LUT, prefixes, signatory)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               legalName: { type: string }
 *               tradeName: { type: string }
 *               gstin: { type: string }
 *               pan: { type: string }
 *               cin: { type: string }
 *               address: { type: string }
 *               city: { type: string }
 *               state: { type: string }
 *               stateCode: { type: string }
 *               postalCode: { type: string }
 *               sacCode: { type: string, description: Confirm with your CA }
 *               lutArn: { type: string }
 *               lutFy: { type: string, example: '2026-27' }
 *               invoicePrefix: { type: string, example: KF }
 *               creditNotePrefix: { type: string, example: KFCN }
 *               signatoryName: { type: string }
 *               supportEmail: { type: string }
 *               supportPhone: { type: string }
 *     responses:
 *       200: { description: Updated profile }
 */
router.get('/seller-profile', requireSuperAdmin, saGetSellerProfile);
router.put('/seller-profile', requireSuperAdmin, saUpdateSellerProfile);

/**
 * @swagger
 * /api/superadmin/billing/subscriptions:
 *   get:
 *     summary: All subscriptions (filters status, planCode, gateway, workspaceId)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, example: 'active,past_due' } }
 *       - { in: query, name: planCode, schema: { type: string } }
 *       - { in: query, name: gateway, schema: { type: string } }
 *       - { in: query, name: workspaceId, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: '{ items, total, page, limit }' }
 */
router.get('/subscriptions', requireSuperAdmin, saListSubscriptions);

/**
 * @swagger
 * /api/superadmin/billing/workspaces/{workspaceId}:
 *   get:
 *     summary: One workspace's billing — subscriptions with history, payments, invoices and audit log
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ workspace, subscriptions, payments, invoices, auditLog }' }
 */
router.get('/workspaces/:workspaceId', requireSuperAdmin, saGetWorkspaceBilling);

/**
 * @swagger
 * /api/superadmin/billing/workspaces/{workspaceId}/dashboard:
 *   get:
 *     summary: The customer's billing dashboard for one workspace (one row per seat / module purchase) plus the main plan facts, for the admin console
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ metrics, rows, wallets, history, addOns, purchases, main }' }
 * /api/superadmin/billing/workspaces/{workspaceId}/purchases/{id}/{kind}:
 *   post:
 *     summary: cancel / reactivate a monthly extra, or end a prepaid extra now (reason required for end). Never touches the main plan.
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: kind, required: true, schema: { type: string, enum: [cancel, reactivate, end] } }
 *     responses:
 *       200: { description: ok }
 * /api/superadmin/billing/workspaces/{workspaceId}/extras/grant:
 *   post:
 *     summary: Give extra seats / modules free for 1–36 months (note required). No payment or invoice.
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: '{ id, endsAt }' }
 */
router.get('/workspaces/:workspaceId/dashboard', requireSuperAdmin, saWorkspaceDashboard);
router.post('/workspaces/:workspaceId/purchases/:id/:kind', requireSuperAdmin, saPurchaseAction);
router.post('/workspaces/:workspaceId/extras/grant', requireSuperAdmin, saGrantExtra);

/**
 * @swagger
 * /api/superadmin/billing/workspaces/{workspaceId}/override:
 *   post:
 *     summary: Extend a trial or grace period, comp / Enterprise plan on manual billing, custom limits, or end a plan now
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [action]
 *             properties:
 *               action: { type: string, enum: [extend_trial, extend_grace, set_plan, set_limits, end_now] }
 *               days: { type: integer, description: extend_trial / extend_grace }
 *               planCode: { type: string, description: set_plan }
 *               modules: { type: array, items: { type: string }, description: set_plan — omitted = every live module }
 *               seats: { type: integer, description: set_plan — PAID seats (the owner's free seat is on top); omitted = the tier seat limit. Fewer than the people holding a seat → 422 SEATS_BELOW_TEAM_SIZE unless force }
 *               force: { type: boolean, description: set_plan — allow seats below the current team size }
 *               interval: { type: string, enum: [month, year] }
 *               amountMinor: { type: integer, description: 'set_plan: GST-exclusive custom price (0 for comp)' }
 *               periodEnd: { type: string, format: date-time, description: set_plan }
 *               customLimits: { type: object, description: 'set_plan / set_limits — overrides plan limits' }
 *               note: { type: string }
 *     responses:
 *       200: { description: '{ subscription }' }
 */
router.post('/workspaces/:workspaceId/override', requireSuperAdmin, saOverride);

/**
 * @swagger
 * /api/superadmin/billing/workspaces/{workspaceId}/payments:
 *   post:
 *     summary: Record an offline payment (bank transfer, cheque) against a manually billed plan — issues the GST invoice and extends the period
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amountMinor, reference]
 *             properties:
 *               amountMinor: { type: integer, description: GST-inclusive amount received }
 *               reference: { type: string, description: UTR / cheque number }
 *               paidAt: { type: string, format: date-time }
 *               periodEnd: { type: string, format: date-time }
 *     responses:
 *       201: { description: '{ payment }' }
 */
router.post('/workspaces/:workspaceId/payments', requireSuperAdmin, saRecordManualPayment);

/**
 * @swagger
 * /api/superadmin/billing/workspaces/{workspaceId}/currency:
 *   put:
 *     summary: Change a workspace's locked billing currency (only with no live subscription)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: workspaceId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [currency], properties: { currency: { type: string, enum: [INR, USD] } } }
 *     responses:
 *       200: { description: OK }
 */
router.put('/workspaces/:workspaceId/currency', requireSuperAdmin, saSetBillingCurrency);

/**
 * @swagger
 * /api/superadmin/billing/payments:
 *   get:
 *     summary: Payments ledger (filters workspaceId, gateway, uninvoiced=true)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ items, total, page, limit }' }
 */
router.get('/payments', requireSuperAdmin, saListPayments);

/**
 * @swagger
 * /api/superadmin/billing/payments/{id}/refund:
 *   post:
 *     summary: Refund a payment (full by default, or partial). Issues a credit note when the gateway confirms. Access is the superadmin's choice.
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               amountMinor: { type: integer, description: Omit for a full refund }
 *               reason: { type: string }
 *               endAccess: { type: string, enum: [no, now, period_end], default: 'no' }
 *     responses:
 *       200: { description: '{ refund }' }
 *       422: { description: INVALID_REFUND_AMOUNT | PARTIAL_REFUND_UNSUPPORTED }
 */
router.post('/payments/:id/refund', requireSuperAdmin, saRefund);

/**
 * @swagger
 * /api/superadmin/billing/invoices/issue-pending:
 *   post:
 *     summary: Issue GST invoices for payments received while the seller profile was incomplete
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ issued, skipped }' }
 */
router.post('/invoices/issue-pending', requireSuperAdmin, saIssuePendingInvoices);

/**
 * @swagger
 * /api/superadmin/billing/invoices/{id}/pdf:
 *   get:
 *     summary: Any workspace's invoice / credit note as PDF
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: PDF }
 */
router.get('/invoices/:id/pdf', requireSuperAdmin, saInvoicePdf);

/**
 * @swagger
 * /api/superadmin/billing/webhook-events:
 *   get:
 *     summary: "Webhook queue — normalised events with status received | processing | processed | ignored | failed | dead (filters gateway, status, event)"
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ items, total, page, limit }' }
 */
router.get('/webhook-events', requireSuperAdmin, saListWebhookEvents);

/**
 * @swagger
 * /api/superadmin/billing/webhook-events/{id}/replay:
 *   post:
 *     summary: Put a stored event back in the queue (e.g. a dead-lettered one after a fix). Idempotent — an applied payment is never recorded twice.
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Processed }
 */
router.post('/webhook-events/:id/replay', requireSuperAdmin, saReplayWebhookEvent);

/**
 * @swagger
 * /api/superadmin/billing/reports:
 *   get:
 *     summary: MRR by currency, subscriptions by status, revenue by gateway, trial conversion, paid churn
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, schema: { type: string, format: date } }
 *       - { in: query, name: to, schema: { type: string, format: date } }
 *     responses:
 *       200: { description: Report }
 */
router.get('/reports', requireSuperAdmin, saReports);

/**
 * @swagger
 * /api/superadmin/billing/audit-log:
 *   get:
 *     summary: Billing audit log (filters workspaceId, action)
 *     tags: [SuperAdmin Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ items, total, page, limit }' }
 */
router.get('/audit-log', requireSuperAdmin, saAuditLog);

export default router;
