import { Request, Response } from 'express';
import { isBillingCurrency, DEFAULT_BILLING_CURRENCY, BillingCurrency } from '../config/plans';
import {
  publicConfig, calculate, parseCalcInput, createConfiguration, getConfiguration, updateConfiguration,
  createSalesRequest, recordPricingEvent,
} from '../services/payments/pricingConfigurations';
import { sendBillingError } from './billing';

/**
 * Public pricing calculator API (BILLING_V3_PRICING.md §6) — NO login.
 * Mounted at /api/v1/pricing (alias /api/public/pricing) before helmet with
 * open CORS and a per-IP rate limit. A saved configuration is opened with its
 * session token in the `X-Pricing-Session` header (or `?session=`).
 */
const sessionOf = (req: Request) => req.get('x-pricing-session') || (typeof req.query.session === 'string' ? req.query.session : undefined);

// GET /api/v1/pricing/config?currency=INR
export async function pricingConfig(req: Request, res: Response): Promise<void> {
  try {
    const want = String(req.query.currency || DEFAULT_BILLING_CURRENCY).toUpperCase();
    const currency: BillingCurrency = isBillingCurrency(want) ? want : DEFAULT_BILLING_CURRENCY;
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await publicConfig(currency));
  } catch (err) { sendBillingError(res, err, 'pricing/config'); }
}

// POST /api/v1/pricing/calculate
export async function pricingCalculate(req: Request, res: Response): Promise<void> {
  try { res.json(await calculate(parseCalcInput(req.body), { ip: req.ip })); }
  catch (err) { sendBillingError(res, err, 'pricing/calculate'); }
}

// POST /api/v1/pricing/configurations
export async function pricingCreateConfiguration(req: Request, res: Response): Promise<void> {
  try { res.status(201).json(await createConfiguration(req.body, req.ip)); }
  catch (err) { sendBillingError(res, err, 'pricing/configurations'); }
}

// GET /api/v1/pricing/configurations/:id
export async function pricingGetConfiguration(req: Request, res: Response): Promise<void> {
  try { res.json(await getConfiguration(req.params.id, { token: sessionOf(req) }, req.ip)); }
  catch (err) { sendBillingError(res, err, 'pricing/configuration'); }
}

// PUT /api/v1/pricing/configurations/:id
export async function pricingUpdateConfiguration(req: Request, res: Response): Promise<void> {
  try { res.json(await updateConfiguration(req.params.id, { token: sessionOf(req) }, req.body, req.ip)); }
  catch (err) { sendBillingError(res, err, 'pricing/configuration-update'); }
}

// POST /api/v1/pricing/sales-requests
export async function pricingSalesRequest(req: Request, res: Response): Promise<void> {
  try { res.status(201).json(await createSalesRequest(req.body)); }
  catch (err) { sendBillingError(res, err, 'pricing/sales-request'); }
}

// POST /api/v1/pricing/events
export async function pricingEvent(req: Request, res: Response): Promise<void> {
  try { await recordPricingEvent(req.body); res.status(202).json({ ok: true }); }
  catch (err) { sendBillingError(res, err, 'pricing/events'); }
}
