import { Request, Response } from 'express';
import SuperAdmin from '../models/SuperAdmin';
import AdminStaff from '../models/AdminStaff';
import { getAdminStaff } from '../middleware/adminAccess';

// Lets the CRM super-admin console (crm-admin) run the affiliate program:
// clicks, signups, conversions, commissions, payout approval.
//
//   crm-admin ──(super-admin JWT)──► CRM /api/superadmin/affiliate/*
//            ──(ADMIN_BRIDGE_SECRET + admin email)──► Partner /api/internal/admin/*
//
// The browser never sees the bridge secret. Only the endpoints and body
// fields listed below are forwarded — nothing else under the path works.
// Env: AFFILIATE_API_URL, AFFILIATE_ADMIN_BRIDGE_SECRET (= ADMIN_BRIDGE_SECRET on the partner side).

type Route = { method: 'GET' | 'POST' | 'PATCH'; pattern: RegExp; body?: string[]; query?: string[] };

const OBJECT_ID = '[0-9a-fA-F]{24}';
export const BRIDGE_ROUTES: Route[] = [
  { method: 'GET', pattern: /^\/overview$/ },
  { method: 'GET', pattern: /^\/partners$/ },
  { method: 'GET', pattern: /^\/referrals$/, query: ['partner'] },
  { method: 'GET', pattern: /^\/organizations$/ },
  { method: 'GET', pattern: new RegExp(`^/attributions/[A-Za-z0-9_-]{1,64}$`) },
  { method: 'GET', pattern: /^\/commissions$/ },
  { method: 'GET', pattern: /^\/payouts$/ },
  { method: 'GET', pattern: /^\/payouts\/payable$/ },
  { method: 'GET', pattern: /^\/fraud$/ },
  { method: 'GET', pattern: /^\/audit-log$/ },
  { method: 'GET', pattern: new RegExp(`^/partners/${OBJECT_ID}/payout-details$`) },
  { method: 'PATCH', pattern: new RegExp(`^/partners/${OBJECT_ID}$`), body: ['status'] },
  { method: 'PATCH', pattern: new RegExp(`^/commissions/${OBJECT_ID}$`), body: ['status', 'reason'] },
  { method: 'PATCH', pattern: new RegExp(`^/payouts/${OBJECT_ID}$`), body: ['status', 'reference'] },
  { method: 'POST', pattern: /^\/payouts\/run$/, body: ['partnerIds', 'reference'] },
  { method: 'POST', pattern: /^\/commissions\/run-lifecycle$/ },
  { method: 'POST', pattern: new RegExp(`^/fraud/${OBJECT_ID}/action$`), body: ['action'] },
];

/**
 * Which admin permission opens each affiliate endpoint. Anything not listed (fraud, audit log,
 * attribution lookups) stays super-admin only. Money movement has its own module.
 */
export function affiliatePermissionFor(method: string, path: string): { module: string; action: 'read' | 'update' } | null {
  const id = '[0-9a-fA-F]{24}';
  const rules: Array<[string, RegExp, { module: string; action: 'read' | 'update' }]> = [
    ['GET', /^\/(overview|partners|referrals|organizations|commissions)$/, { module: 'affiliate', action: 'read' }],
    ['PATCH', new RegExp(`^/partners/${id}$`), { module: 'affiliate', action: 'update' }],
    ['PATCH', new RegExp(`^/commissions/${id}$`), { module: 'affiliate', action: 'update' }],
    ['POST', /^\/commissions\/run-lifecycle$/, { module: 'affiliate', action: 'update' }],
    ['GET', /^\/payouts(\/payable)?$/, { module: 'affiliatePayouts', action: 'read' }],
    ['GET', new RegExp(`^/partners/${id}/payout-details$`), { module: 'affiliatePayouts', action: 'read' }],
    ['PATCH', new RegExp(`^/payouts/${id}$`), { module: 'affiliatePayouts', action: 'update' }],
    ['POST', /^\/payouts\/run$/, { module: 'affiliatePayouts', action: 'update' }],
  ];
  return rules.find(([m, re]) => m === method && re.test(path))?.[2] ?? null;
}

export function matchBridgeRoute(method: string, path: string): Route | undefined {
  return BRIDGE_ROUTES.find((r) => r.method === method && r.pattern.test(path));
}

function pick(src: Record<string, unknown> | undefined, keys: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (src && src[k] !== undefined) out[k] = src[k];
  return out;
}

export async function affiliateAdminProxy(req: Request, res: Response): Promise<void> {
  const base = (process.env.AFFILIATE_API_URL || '').replace(/\/+$/, '');
  const secret = process.env.AFFILIATE_ADMIN_BRIDGE_SECRET;
  if (!base || !secret) {
    res.status(503).json({ message: 'Affiliate program is not connected (set AFFILIATE_API_URL and AFFILIATE_ADMIN_BRIDGE_SECRET).' });
    return;
  }

  const path = req.path.replace(/\/+$/, '') || '/';
  const route = matchBridgeRoute(req.method, path);
  if (!route) {
    res.status(404).json({ message: 'Unknown affiliate admin endpoint' });
    return;
  }

  // The partner service only knows super-admin identities. A staff member acts through the super
  // admin who created their account; their own email travels in a separate header for the audit trail.
  const staffCtx = getAdminStaff(req);
  let adminId: unknown = (req as any).userId;
  if (staffCtx) {
    const rec = await AdminStaff.findById(staffCtx.id).select('createdBy').lean();
    adminId = rec?.createdBy;
  }
  const admin = await SuperAdmin.findById(adminId).select('email').lean();
  if (!admin?.email) {
    res.status(403).json({ message: 'Super admin account not found' });
    return;
  }

  const qs = new URLSearchParams();
  for (const k of route.query || []) {
    const v = req.query[k];
    if (typeof v === 'string' && v) qs.set(k, v);
  }
  const url = `${base}/api/internal/admin${path}${qs.toString() ? `?${qs}` : ''}`;
  const body = route.method === 'GET' ? undefined : JSON.stringify(pick(req.body, route.body));

  let upstream: globalThis.Response;
  try {
    upstream = await fetch(url, {
      method: route.method,
      headers: {
        'Content-Type': 'application/json',
        'X-Cubigent-Admin-Bridge-Secret': secret,
        'X-Cubigent-Admin-Email': admin.email,
        ...(staffCtx ? { 'X-Cubigent-Acting-Staff': staffCtx.email } : {}),
      },
      body,
      signal: AbortSignal.timeout(Number(process.env.AFFILIATE_TIMEOUT_MS || 10000)),
    });
  } catch (err) {
    const timedOut = (err as Error).name === 'TimeoutError';
    res.status(502).json({ message: timedOut ? 'Affiliate service timed out' : 'Affiliate service is unreachable' });
    return;
  }

  const text = await upstream.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }

  // Never pass a 401 through: crm-admin logs the super-admin out on any 401,
  // and here it would only mean the two servers' bridge secrets don't match.
  if (upstream.status === 401 || upstream.status === 503) {
    console.error(`[affiliate-bridge] ${upstream.status} from affiliate service: ${(data as any)?.message}`);
    res.status(502).json({ message: 'Affiliate service rejected the connection. Check AFFILIATE_ADMIN_BRIDGE_SECRET / ADMIN_BRIDGE_SECRET.' });
    return;
  }
  res.status(upstream.status).json(data);
}
