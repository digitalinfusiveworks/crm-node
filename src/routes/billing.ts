import { Router } from 'express';
import { requireOwnerOrAdminAccess, requireWorkspaceUser } from '../middleware/auth';
import {
  listPlans, postQuote, paymentMethods, getEntitlement, getMyBilling, current, listPayments, checkoutStatus,
  getBillingDetails, updateBillingDetails, createSubscription, verifySubscriptionHandler, createOrder, verifyOrderHandler,
  addOnsList, addOnsOrder, addOnsQuote, purchasesList, subscriptionsDashboard, extraQuote, extraOrder, renewalBundleQuote, renewalBundleOrder, extraMonthly, purchaseCancel, purchaseReactivate, purchasePayNow, demoComplete, referralStateHandler, payNowHandler, changePreview, changeConfirm, changeCancel, cancel, reactivate, paymentMethod,
  listInvoices, invoiceDownload, invoicePdf, invoiceFile, paymentInvoice, createRefundRequest, listRefundRequests,
  getConfigurationHandler, claimConfigurationHandler, startTrialFromConfiguration, startFreeTrialFromConfiguration, startFreeTrialDirect, checkoutFromConfiguration,
} from '../controllers/billing';

const router = Router();
// The workspace owner and Admin-access members have identical billing rights (BILLING_V2_PLAN.md decision 10).
const billingAdmin = requireOwnerOrAdminAccess;

/**
 * @swagger
 * tags:
 *   - name: Billing
 *     description: "SaaS billing (BILLING_V3_PRICING.md) — SEATS × seat price + MODULES (flat each) + usage TIER (Base ₹0 included); monthly auto-pay with a 30-day trial (chosen seats + modules, Base-tier usage) or prepaid 12/24/36 months; Razorpay / Cashfree / PayPal; invoices; refund requests. Amounts are minor units (paise / cents). The browser never sends a price. Currency: the customer picks it (default INR) until the first purchase locks it."
 */

/**
 * @swagger
 * /api/billing/plans:
 *   get:
 *     summary: Catalogue — seat price + min/max seats, modules (monthly price, availability), usage tiers (price + usage), prepaid terms, trial eligibility, payment options
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: currency, schema: { type: string, enum: [INR, USD] }, description: 'Ignored once the workspace currency is locked' }
 *     responses:
 *       200: { description: '{ currency, currencyLocked, currencies[], gst, pricingVersion, seat, tiers[], defaultTierCode, modules[], terms[], billingTypes[], trialEligible, gateways[], mandate }' }
 */
router.get('/plans', requireWorkspaceUser, listPlans);

/**
 * @swagger
 * /api/billing/quote:
 *   post:
 *     summary: "Price a purchase server-side: seats + modules + usage tier + billing type + term + coupon → itemised lines and totals"
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [seats, modules, billingType]
 *             properties:
 *               seats: { type: integer, example: 5, description: paid seats (the owner's own seat is free and on top) }
 *               modules: { type: array, items: { type: string, enum: [crm, marketing, support, projects, hrms, finance, clients, meetings] } }
 *               tierCode: { type: string, enum: [base, starter, growth, business], default: base }
 *               billingType: { type: string, enum: [recurring, prepaid] }
 *               termMonths: { type: integer, enum: [12, 24, 36], description: prepaid only }
 *               couponCode: { type: string }
 *               currency: { type: string, enum: [INR, USD], description: 'default INR; must match once locked (409 CURRENCY_LOCKED)' }
 *     responses:
 *       200: { description: '{ quote, lines[], terms[], seats, modules, tierCode, currency, gst, pricingVersion, firstCharge?, monthly?, trial?, startsAt?, endsAt? }' }
 *       409: { description: CURRENCY_LOCKED }
 *       422: { description: 'SEATS_* | MODULES_REQUIRED | UNKNOWN_MODULE | MODULE_NOT_AVAILABLE | MODULE_PRICE_NOT_SET | SEAT_PRICE_NOT_SET | TIER_NOT_PURCHASABLE | INVALID_TERM | COUPON_* | AMOUNT_TOO_SMALL' }
 */
router.post('/quote', billingAdmin, postQuote);

/**
 * @swagger
 * /api/billing/payment-methods:
 *   get:
 *     summary: Payment methods our custom checkout can offer per gateway for this workspace's currency (cards always use the gateway's own card form)
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ currency, gateways[{ code, label, isDefault, oneTime[], recurring[] }] }' }
 */
router.get('/payment-methods', billingAdmin, paymentMethods);

/**
 * @swagger
 * /api/billing/entitlement:
 *   get:
 *     summary: What this workspace can use right now — modules, features, limits, paid-through date, state
 *     description: "state is free | trialing | active | past_due | cancelling | expired. During the trial `modules` are only the ones chosen at checkout."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: Entitlement }
 */
router.get('/entitlement', requireWorkspaceUser, getEntitlement);

/**
 * @swagger
 * /api/billing/me:
 *   get:
 *     summary: Entitlement summary; owner / Admin also get the current plan, scheduled plan, next charge and billing-details gaps
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: Billing summary }
 */
router.get('/me', requireWorkspaceUser, getMyBilling);

/**
 * @swagger
 * /api/billing/current:
 *   get:
 *     summary: The live subscription, any purchase booked to start later, the next charge (amount + date) or prepaid expiry
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ subscription, scheduled, nextCharge, expiresAt }' }
 */
router.get('/current', billingAdmin, current);

/**
 * @swagger
 * /api/billing/payments:
 *   get:
 *     summary: Every payment attempt with its status (pending, captured, failed, refunded, partially_refunded, disputed, under_review)
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string }, description: comma-separated }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: '{ items[], total, page, limit }' }
 */
router.get('/payments', billingAdmin, listPayments);

/**
 * @swagger
 * /api/billing/status/{id}:
 *   get:
 *     summary: Poll a checkout (subscription id or payment intent id) after returning from the payment screen
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Current status }
 */
router.get('/status/:id', billingAdmin, checkoutStatus);

/**
 * @swagger
 * /api/billing/details:
 *   get:
 *     summary: Billing details printed on GST invoices, billing currency and what is missing for checkout
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ details, saved, billingCurrency, currencyLocked, missing[] }' }
 *   put:
 *     summary: Update billing details. GSTIN is validated and sets the state code.
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               legalName: { type: string }
 *               gstin: { type: string }
 *               address: { type: string }
 *               city: { type: string }
 *               state: { type: string }
 *               stateCode: { type: string }
 *               country: { type: string }
 *               postalCode: { type: string }
 *               email: { type: string }
 *               phone: { type: string }
 *     responses:
 *       200: { description: Saved }
 */
router.get('/details', billingAdmin, getBillingDetails);
router.put('/details', billingAdmin, updateBillingDetails);

/**
 * @swagger
 * /api/billing/subscriptions:
 *   post:
 *     summary: "Monthly plan: set up the auto-pay mandate (max = 2× the monthly total). Eligible workspaces get a 30-day trial with the chosen seats + modules and Base-tier usage; otherwise access starts now and the first month is charged right away."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [seats, modules, gateway]
 *             properties:
 *               seats: { type: integer }
 *               tierCode: { type: string, enum: [base, starter, growth, business], default: base }
 *               modules: { type: array, items: { type: string } }
 *               currency: { type: string, enum: [INR, USD] }
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal] }
 *               mandateMethod: { type: string, enum: [upi, card, emandate, enach] }
 *               couponCode: { type: string }
 *     responses:
 *       201: { description: '{ subscriptionId, status, trial, quote, firstCharge, mandate, checkoutSession }' }
 *       409: { description: 'ALREADY_SUBSCRIBED | ALREADY_SCHEDULED | CHECKOUT_IN_PROGRESS' }
 */
router.post('/subscriptions', billingAdmin, createSubscription);

/**
 * @swagger
 * /api/billing/configurations/{id}:
 *   get:
 *     summary: A calculator configuration (claimed by this workspace, or unclaimed + X-Pricing-Session), re-priced for this workspace
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: header, name: X-Pricing-Session, schema: { type: string } }
 *     responses:
 *       200: { description: '{ configurationId, status, currency, seats, modules, tierCode, billingType, termMonths, couponCode, priceChanged, calculation }' }
 *       404: { description: CONFIGURATION_NOT_FOUND }
 */
router.get('/configurations/:id', billingAdmin, getConfigurationHandler);

/**
 * @swagger
 * /api/billing/configurations/{id}/claim:
 *   post:
 *     summary: Bind a calculator configuration to this workspace (after login). Idempotent.
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, required: [sessionToken], properties: { sessionToken: { type: string } } }
 *     responses:
 *       200: { description: Configuration + calculation }
 *       404: { description: CONFIGURATION_NOT_FOUND (bad token, expired, or claimed by another workspace) }
 */
router.post('/configurations/:id/claim', billingAdmin, claimConfigurationHandler);

/**
 * @swagger
 * /api/billing/configurations/{id}/start-trial:
 *   post:
 *     summary: "Start the monthly plan + 30-day free trial from a configuration (chosen seats + modules, Base-tier usage). 409 TRIAL_NOT_AVAILABLE if the workspace already had a trial — nobody is charged by surprise."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [gateway]
 *             properties:
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal] }
 *               mandateMethod: { type: string, enum: [upi, card, emandate, enach] }
 *               sessionToken: { type: string, description: 'Only if the configuration is not claimed yet' }
 *               couponCode: { type: string, nullable: true, description: 'Omit = the saved coupon; another code replaces it; null or empty = check out without a coupon' }
 *     responses:
 *       201: { description: 'Same as POST /api/billing/subscriptions, plus configurationId' }
 *       409: { description: 'TRIAL_NOT_AVAILABLE | CURRENCY_LOCKED | ALREADY_SUBSCRIBED | CHECKOUT_IN_PROGRESS' }
 *       422: { description: 'TRIAL_MONTHLY_ONLY | BILLING_DETAILS_INCOMPLETE | any quote error' }
 */
router.post('/configurations/:id/start-trial', billingAdmin, startTrialFromConfiguration);

/**
 * @swagger
 * /api/billing/configurations/{id}/start-free-trial:
 *   post:
 *     summary: "Start the card-less free trial from a monthly configuration — no payment method, no charge. The chosen seats + modules with Base-tier usage for the tier's trial days (30). When it ends the workspace goes back to Free until a plan is bought. 409 TRIAL_NOT_AVAILABLE / ALREADY_SUBSCRIBED."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               sessionToken: { type: string, description: 'Only if the configuration is not claimed yet' }
 *     responses:
 *       201: { description: '{ configurationId, subscriptionId, status: trialing, trial { days, startsAt, endsAt, … }, quote }' }
 *       409: { description: 'TRIAL_NOT_AVAILABLE | ALREADY_SUBSCRIBED' }
 *       422: { description: 'any quote error' }
 */
router.post('/configurations/:id/start-free-trial', billingAdmin, startFreeTrialFromConfiguration);

/**
 * @swagger
 * /api/billing/free-trial:
 *   post:
 *     summary: "Start the card-less free trial without a saved configuration"
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [modules, seats]
 *             properties:
 *               tierCode: { type: string }
 *               modules: { type: array, items: { type: string } }
 *               seats: { type: integer }
 *               currency: { type: string, enum: [INR, USD] }
 *     responses:
 *       201: { description: 'As start-free-trial' }
 */
router.post('/free-trial', billingAdmin, startFreeTrialDirect);

/**
 * @swagger
 * /api/billing/configurations/{id}/checkout:
 *   post:
 *     summary: "Check out a configuration: monthly → mandate (trial if eligible), prepaid → order"
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [gateway]
 *             properties:
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal] }
 *               mandateMethod: { type: string, enum: [upi, card, emandate, enach] }
 *               sessionToken: { type: string }
 *               couponCode: { type: string, nullable: true, description: 'Omit = the saved coupon; null or empty = none' }
 *     responses:
 *       201: { description: 'Monthly: as POST /subscriptions · Prepaid: as POST /orders — plus configurationId' }
 */
router.post('/configurations/:id/checkout', billingAdmin, checkoutFromConfiguration);

/**
 * @swagger
 * /api/billing/verify-subscription:
 *   post:
 *     summary: "After the customer authorised the mandate: verify the gateway signature, then re-read the mandate from the gateway"
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [gateway]
 *             properties:
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal] }
 *               razorpay_payment_id: { type: string }
 *               razorpay_order_id: { type: string }
 *               razorpay_signature: { type: string }
 *               subscription: { type: string, description: our subscription id (from the return URL) }
 *     responses:
 *       200: { description: '{ subscriptionId, status, mandateStatus, trialEnd, nextChargeAt }' }
 */
router.post('/verify-subscription', billingAdmin, verifySubscriptionHandler);

/**
 * @swagger
 * /api/billing/orders:
 *   post:
 *     summary: "Prepaid 12 / 24 / 36 months (no trial, no auto-renew). Bought while a paid plan runs, it starts when that plan ends. Send { type: 'pay_now', gateway } instead to pay a past-due monthly plan."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               seats: { type: integer }
 *               tierCode: { type: string, enum: [base, starter, growth, business], default: base }
 *               modules: { type: array, items: { type: string } }
 *               currency: { type: string, enum: [INR, USD] }
 *               termMonths: { type: integer, enum: [12, 24, 36] }
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal] }
 *               couponCode: { type: string }
 *               type: { type: string, enum: [prepaid, pay_now] }
 *     responses:
 *       201: { description: '{ intentId, quote, startsAt, endsAt, checkoutSession }' }
 */
router.post('/orders', billingAdmin, createOrder);

/**
 * @swagger
 * /api/billing/verify-order:
 *   post:
 *     summary: "After paying an order: signature check, then the order AND payment are fetched from the gateway — captured, same order, amount, currency and workspace, or no access"
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [gateway]
 *             properties:
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal] }
 *               razorpay_payment_id: { type: string }
 *               razorpay_order_id: { type: string }
 *               razorpay_signature: { type: string }
 *               intent: { type: string }
 *     responses:
 *       200: { description: "{ intentId, status: succeeded | pending | failed | needs_review, subscriptionId?, startsAt?, endsAt? }" }
 */
router.post('/verify-order', billingAdmin, verifyOrderHandler);

/**
 * @swagger
 * /api/billing/addons:
 *   get:
 *     summary: "Usage add-ons (top-ups): the packs on sale for this workspace, whether it can buy one now, and the packs running. A pack adds its AI credits / emails / storage / WhatsApp on top of the plan for 1 month."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: "{ currency, gst, eligible, reason?, validMonths, packs[] { code, name, usage, priceMinor, taxMinor, totalMinor }, gateways[], active[] }" }
 */
router.get('/addons', billingAdmin, addOnsList);

/**
 * @swagger
 * /api/billing/referral:
 *   get:
 *     summary: "May this workspace add an affiliate referral code when buying? A code can be sent as `referralCode` on POST /subscriptions, /orders and /configurations/:id/start-trial | /checkout. It is confirmed with the partner service BEFORE payment starts (422 REFERRAL_CODE_INVALID if the code is wrong, 503 REFERRAL_UNAVAILABLE if the partner service can't be reached). Only possible before the first payment and when the workspace has no referral yet."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: "{ canEnterCode: true } or { canEnterCode: false, reason: ALREADY_REFERRED | ALREADY_CUSTOMER | NOT_AVAILABLE, code?, pending? }" }
 */
router.get('/referral', billingAdmin, referralStateHandler);

/**
 * @swagger
 * /api/billing/addons/orders:
 *   post:
 *     summary: "Buy a usage add-on: priced on the server, returns the gateway checkout session. Confirm with POST /api/billing/verify-order, then poll GET /api/billing/status/:intentId. Needs an active or trial plan."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [packCode]
 *             properties:
 *               packCode: { type: string, enum: [starter, growth, business] }
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal], description: "Default gateway when omitted" }
 *     responses:
 *       201: { description: "{ intentId, pack, quote, checkoutSession }" }
 *       404: { description: PACK_NOT_FOUND }
 *       409: { description: "NO_ACTIVE_PLAN | PAYMENT_DUE | PLAN_ENDING | CURRENCY_LOCKED" }
 *       422: { description: "BILLING_DETAILS_INCOMPLETE | GATEWAY_NOT_AVAILABLE" }
 */
router.post('/addons/orders', billingAdmin, addOnsOrder);

/**
 * @swagger
 * /api/billing/addons/quote:
 *   post:
 *     summary: "Price a usage add-on: pick a resource (emails, AI credits, storage, WhatsApp) and how much; the price is worked out on the server from the SuperAdmin's volume pricing. Nothing is created."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [resource, quantity]
 *             properties:
 *               resource: { type: string, enum: [emailCredits, aiCredits, storageBytes, whatsappCredits] }
 *               quantity: { type: integer, description: "Emails / AI credits / WhatsApp credits as a count; storage in GB" }
 *     responses:
 *       200: { description: "{ resource, quantity, currency, gst, priceMinor, taxMinor, totalMinor, unitPriceMinor, validMonths }" }
 *       422: { description: "ADDON_NOT_AVAILABLE | ADDON_QUANTITY_INVALID | ADDON_PRICE_NOT_SET" }
 */
router.post('/addons/quote', billingAdmin, addOnsQuote);

/**
 * @openapi
 * /api/billing/purchases:
 *   get:
 *     tags: [Billing]
 *     summary: Everything running (main plan, extra purchases, add-ons) with each end date, and the pooled totals
 * /api/billing/extra/quote:
 *   post:
 *     tags: [Billing]
 *     summary: Price extra seats + modules at the chosen term and at every term (1, 12, 24, 36 months)
 * /api/billing/extra/orders:
 *   post:
 *     tags: [Billing]
 *     summary: Start a separate purchase of extra seats + modules with its own term
 */
router.get('/purchases', billingAdmin, purchasesList);
router.get('/subscriptions', billingAdmin, subscriptionsDashboard);
router.post('/extra/quote', billingAdmin, extraQuote);
router.post('/extra/orders', billingAdmin, extraOrder);
router.post('/renewal-bundle/quote', billingAdmin, renewalBundleQuote);
router.post('/renewal-bundle/orders', billingAdmin, renewalBundleOrder);
// Extra seats billed monthly on their own auto-pay, and the actions on one of them.
router.post('/extra/subscriptions', billingAdmin, extraMonthly);
router.post('/purchases/:id/cancel', billingAdmin, purchaseCancel);
router.post('/purchases/:id/reactivate', billingAdmin, purchaseReactivate);
router.post('/purchases/:id/pay-now', billingAdmin, purchasePayNow);

/**
 * @swagger
 * /api/billing/demo/complete:
 *   post:
 *     summary: "Demo payments only (e.g. crm.keywordsfly.com): record the outcome picked in the dummy payment window. 404 everywhere else. Then call verify-order / verify-subscription with { gateway, demo_reference } as for a real payment."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reference, outcome]
 *             properties:
 *               reference: { type: string }
 *               outcome: { type: string, enum: [success, failed] }
 *     responses:
 *       200: { description: "{ reference, outcome, kind, demo: true }" }
 *       404: { description: "Demo payments are off, or this payment isn't yours" }
 */
router.post('/demo/complete', billingAdmin, demoComplete);

/**
 * @swagger
 * /api/billing/pay-now:
 *   post:
 *     summary: Pay a past-due monthly plan now through checkout (auto-pay mandate stays in place)
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { gateway: { type: string, enum: [razorpay, cashfree, paypal] } } }
 *     responses:
 *       200: { description: '{ intentId, checkoutSession, amount, periodStart, periodEnd }' }
 */
router.post('/pay-now', billingAdmin, payNowHandler);

/**
 * @swagger
 * /api/billing/change-plan/preview:
 *   post:
 *     summary: "What changing seats / modules / usage tier would do: an increase is charged now, prorated to the end of the period (or prepaid term); a decrease applies from the next charge (or renewal), no refund. Fewer seats than people holding one → blockers[]."
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [modules]
 *             properties:
 *               modules: { type: array, items: { type: string }, description: the FULL list wanted }
 *               seats: { type: integer, description: omitted = keep }
 *               tierCode: { type: string, enum: [base, starter, growth, business], description: omitted = keep }
 *     responses:
 *       200: { description: '{ kind, effective: now | next_charge | renewal, effectiveAt, charge, blockers[], needsAutopay, current, target }' }
 */
router.post('/change-plan/preview', billingAdmin, changePreview);

/**
 * @swagger
 * /api/billing/change-plan:
 *   post:
 *     summary: Change seats, modules and / or usage tier. Increases are paid now (card / eNACH mandates are charged directly, otherwise checkout); decreases are scheduled. During the trial changes apply at once.
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [modules]
 *             properties:
 *               modules: { type: array, items: { type: string } }
 *               seats: { type: integer }
 *               tierCode: { type: string, enum: [base, starter, growth, business] }
 *               gateway: { type: string, description: for a checkout payment }
 *     responses:
 *       200: { description: '{ applied } | { pending, intentId, viaMandate, checkoutSession } | { scheduled, effectiveAt }' }
 *       422: { description: 'NO_CHANGE | DOWNGRADE_BLOCKED (blockers[])' }
 *   delete:
 *     summary: Cancel a scheduled decrease
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: Cancelled }
 */
router.post('/change-plan', billingAdmin, changeConfirm);
router.delete('/change-plan', billingAdmin, changeCancel);

/**
 * @swagger
 * /api/billing/cancel-subscription:
 *   post:
 *     summary: Stop renewing — access continues to the paid-through date (trial — no charge). Past due ends now. Also cancels a monthly plan booked to start after a prepaid term.
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { reason: { type: string } } }
 *     responses:
 *       200: { description: '{ ok, endsAt, message }' }
 */
router.post('/cancel-subscription', billingAdmin, cancel);

/**
 * @swagger
 * /api/billing/reactivate:
 *   post:
 *     summary: Undo a cancellation before the period ends
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ ok, needsAutopay }' }
 */
router.post('/reactivate', billingAdmin, reactivate);

/**
 * @swagger
 * /api/billing/payment-method:
 *   post:
 *     summary: Authorise auto-pay again, or move it to another gateway / method. Takes effect from the next charge.
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [gateway]
 *             properties:
 *               gateway: { type: string, enum: [razorpay, cashfree, paypal] }
 *               mandateMethod: { type: string, enum: [upi, card, emandate, enach] }
 *     responses:
 *       200: { description: '{ subscriptionId, checkoutSession, firstChargeAt }' }
 */
router.post('/payment-method', billingAdmin, paymentMethod);

/**
 * @swagger
 * /api/billing/invoices:
 *   get:
 *     summary: GST invoices and credit notes with status (issued / void / credited)
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ items[], total, page, limit }' }
 */
router.get('/invoices', billingAdmin, listInvoices);

/**
 * @swagger
 * /api/billing/invoices/{id}/download:
 *   get:
 *     summary: Short-lived signed URL to the stored PDF (202 while it is still being prepared)
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ url, expiresInSeconds, fileName }' }
 *       202: { description: '{ pending: true, fallbackUrl }' }
 */
router.get('/invoices/:id/download', billingAdmin, invoiceDownload);

/**
 * @swagger
 * /api/billing/invoices/{id}/pdf:
 *   get:
 *     summary: The PDF itself (redirects to the stored file; renders on the fly only until it is stored)
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: PDF }
 *       302: { description: Redirect to the signed S3 URL }
 */
router.get('/invoices/:id/pdf', billingAdmin, invoicePdf);

/**
 * @swagger
 * /api/billing/invoices/{id}/file:
 *   get:
 *     summary: The invoice PDF bytes (inline for preview; add ?download=1 for an attachment). Needs the Bearer token, so fetch it as a blob.
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: download, schema: { type: string, enum: ['1'] } }
 *     responses:
 *       200: { description: PDF }
 *       404: { description: Invoice not found }
 */
router.get('/invoices/:id/file', billingAdmin, invoiceFile);

/**
 * @swagger
 * /api/billing/payments/{id}/invoice:
 *   post:
 *     summary: The invoice for a paid payment — issued now if it was held back. Idempotent.
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ invoiceId, number }' }
 *       409: { description: INVOICE_NOT_READY (seller details incomplete) or NO_INVOICE_FOR_PAYMENT }
 */
router.post('/payments/:id/invoice', billingAdmin, paymentInvoice);

/**
 * @swagger
 * /api/billing/refund-requests:
 *   post:
 *     summary: Ask the SuperAdmin for a refund (only the SuperAdmin can refund)
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [paymentId, reason]
 *             properties:
 *               paymentId: { type: string }
 *               amountMinor: { type: integer, description: omit for the full remaining amount }
 *               reason: { type: string }
 *     responses:
 *       201: { description: '{ request }' }
 *       409: { description: REQUEST_OPEN }
 *   get:
 *     summary: This workspace's refund requests and their status
 *     tags: [Billing]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ items[] }' }
 */
router.post('/refund-requests', billingAdmin, createRefundRequest);
router.get('/refund-requests', billingAdmin, listRefundRequests);

export default router;
