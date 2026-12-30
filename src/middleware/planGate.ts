import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { featureFor, FeatureDef, GateRequest } from '../config/plans';
import { moduleDef, moduleForPath, ModuleKey } from '../config/billingModules';
import { globalModuleForPath, GLOBAL_MODULES, blockedApi } from '../config/globalModules';
import { offFor } from '../services/workspaceSwitch';
import { getEntitlements, planLimitsEnforced, Entitlements } from '../services/entitlementService';

/**
 * Module / feature gating by URL, mounted ONCE in index.ts before the module
 * routers (BILLING_V2_PLAN.md §5).
 *
 *   core paths (auth, billing, team, settings …)      → always open
 *   PAID v3 workspace (trial / active / grace), path  → STRICT MODULE LOCK (pricing v3):
 *       of a module it did not buy                      locked, Free allowances included
 *                                                       ("the selected seats can only use
 *                                                       the selected modules")
 *   a PAID feature (config/plans.ts › FEATURES)       → open only if the workspace
 *       owns that feature's module (trial: the modules chosen at checkout),
 *       or — for module 'any' features — has any paid plan
 *   everything else                                   → Free allowance (counts
 *       are capped by quotas.ts)
 *
 * FAIL CLOSED (decision 14): if the entitlement lookup errors, a paid feature
 * is refused with 503. Login, billing and account recovery are never gated,
 * so a customer can always reach the billing page. No data is ever deleted.
 *
 * It only decodes the bearer token — it never rejects a missing or bad token
 * (the router's own requireAuth does that), so public routes under a gated
 * prefix keep working. Superadmin calls are never gated.
 *
 * 403 codes (same shape as QuotaExceededError):
 *   SUBSCRIPTION_EXPIRED  the workspace's plan lapsed — only Free features work
 *   MODULE_NOT_IN_PLAN    the workspace hasn't bought (or trialled) this module
 *   FEATURE_NOT_IN_PLAN   the current plan doesn't include this feature
 * 503: ENTITLEMENT_UNAVAILABLE
 */
// v2 / legacy plans (no seats on the subscription) keep the v2 rule — only paid FEATURES are locked —
// until they change plan (Entitlements.strictModules).
const NEVER_GATED = ['/api/auth', '/api/billing', '/api/superadmin', '/api/webhooks', '/api/public', '/api/v1/public', '/api/notifications', '/api-docs', '/health'];

export type GateDecision =
  | { allow: true }
  | { allow: false; status: 403; body: Record<string, unknown> };

/** Pure decision for one request — exported for tests. */
export function gateDecision(req: GateRequest, ent: Pick<Entitlements, 'features' | 'modules' | 'paid' | 'state' | 'tier' | 'planName'> & { strictModules?: boolean; disabledModules?: ModuleKey[]; lapsed?: boolean }): GateDecision {
  // Strict module lock: a paid (v3, seat-based) workspace only reaches the modules it bought.
  const pathModule: ModuleKey | null = moduleForPath(req.path.toLowerCase());
  // Switched off for the whole platform by the SuperAdmin: closed for everyone, on every plan.
  const globalKey = globalModuleForPath(req.path) || pathModule;
  // (Single parts are closed earlier, in planGate, by blockedApi.)
  if (globalKey && (ent.disabledModules as string[] | undefined)?.includes(globalKey)) {
    const gm = GLOBAL_MODULES.find((m) => m.key === globalKey);
    const moduleName = gm?.name || moduleDef(globalKey)?.name || globalKey;
    return { allow: false, status: 403, body: { code: 'MODULE_DISABLED', feature: null, featureLabel: null, module: globalKey, moduleName, tier: ent.tier, message: `${moduleName} isn’t available right now.` } };
  }
  if (((ent.strictModules ?? ent.paid) && ent.paid || ent.lapsed) && pathModule && !ent.modules.includes(pathModule)) {
    const moduleName = moduleDef(pathModule)?.name || pathModule;
    return {
      allow: false,
      status: 403,
      body: {
        code: 'MODULE_NOT_IN_PLAN',
        feature: null,
        featureLabel: null,
        module: pathModule,
        moduleName,
        tier: ent.tier,
        message: `${moduleName} isn't in your plan. Add the ${moduleName} module from the Billing page.`,
      },
    };
  }
  const feature: FeatureDef | null = featureFor(req);
  if (!feature) return { allow: true };
  if (ent.features.includes(feature.key)) return { allow: true };
  const expired = ent.state === 'expired';
  const moduleMissing = feature.module !== 'any' && ent.paid && !ent.modules.includes(feature.module);
  const moduleName = feature.module !== 'any' ? moduleDef(feature.module)?.name || feature.module : undefined;
  return {
    allow: false,
    status: 403,
    body: {
      code: expired ? 'SUBSCRIPTION_EXPIRED' : moduleMissing ? 'MODULE_NOT_IN_PLAN' : 'FEATURE_NOT_IN_PLAN',
      feature: feature.key,
      featureLabel: feature.label,
      module: feature.module === 'any' ? null : feature.module,
      moduleName: moduleName || null,
      tier: ent.tier,
      message: expired
        ? `Your plan has expired, so ${feature.label} is locked. Renew to unlock it — your data is safe.`
        : moduleMissing
          ? `${feature.label} is part of the ${moduleName} module, which isn't in your plan. Add it from the Billing page.`
          : `${feature.label} isn't included in the ${ent.planName} plan. Upgrade to use it.`,
    },
  };
}

export async function planGate(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Express routes are case-insensitive, so match on the lower-cased path ("/API/Invoices" is "/api/invoices").
  const path = req.path.toLowerCase();
  if (!path.startsWith('/api/') || NEVER_GATED.some((p) => path === p || path.startsWith(p + '/'))) { next(); return; }
  const gateReq: GateRequest = { method: req.method, path, body: req.body };
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) { next(); return; }
  let payload: { id: string; accountType?: string; invitedBy?: string };
  try {
    payload = jwt.verify(header.slice(7), process.env.JWT_SECRET!) as typeof payload;
  } catch {
    next(); return;
  }
  if (payload.accountType === 'superadmin' || payload.accountType === 'staff') { next(); return; }
  const workspaceId = payload.accountType === 'member' ? payload.invitedBy : payload.id;
  if (!workspaceId) { next(); return; }

  // The platform switch (Admin → Global modules) applies whether or not plan limits are enforced.
  let off: string[] = [];
  try {
    off = await offFor(workspaceId);
  } catch (err) {
    console.error('[planGate] could not read the global module switches', err);
  }
  const closed = blockedApi(req.method, path, off);
  if (closed) {
    res.status(403).json({ code: 'MODULE_DISABLED', feature: null, featureLabel: null, module: closed.key, moduleName: closed.name, message: `${closed.name} isn’t available right now.` });
    return;
  }
  if (!planLimitsEnforced() || (!featureFor(gateReq) && !moduleForPath(path))) { next(); return; }

  let ent: Entitlements;
  try {
    ent = await getEntitlements(workspaceId);
  } catch (err) {
    // Fail closed: never open a paid feature we couldn't verify. Billing and login stay reachable.
    console.error('[planGate] entitlement lookup failed — refusing paid feature', err);
    res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE', message: 'We could not check your plan right now. Please try again in a moment.' });
    return;
  }
  const decision = gateDecision(gateReq, ent);
  if (decision.allow) { next(); return; }
  res.status(decision.status).json(decision.body);
}
