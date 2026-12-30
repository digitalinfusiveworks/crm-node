/**
 * Auth-coverage sweep over EVERY endpoint the app mounts (~900), discovered by
 * parsing src/app.ts + src/routes/*.ts (tests/helpers/routeInventory.ts).
 *
 * A new route is therefore checked automatically:
 *   - anonymous calls must be rejected with 401, unless the route is on the
 *     explicit PUBLIC allow-list below (adding a public route = a reviewed change here)
 *   - super-admin consoles must reject a workspace owner's token (403)
 */
import { api, as } from '../helpers/api';
import { routeInventory, concretePath, RouteDef } from '../helpers/routeInventory';
import { createOwner } from '../helpers/factories';

jest.setTimeout(170_000);

/** Endpoints that are intentionally reachable without a login. Keep this list reviewed. */
const PUBLIC: RegExp[] = [
  /^\/api\/webhooks\//,                       // payment gateway callbacks (signature-verified)
  /^\/api\/(v1\/)?public\//,                  // public forms, appointment booking, popups, quotes, invoices, pricing
  /^\/api\/v1\/pricing\//,
  /^\/blog\/:slug$/,
  /^\/api\/auth\/(register|verify-otp|resend-otp|login|forgot-password|reset-password|employee-setup|referral-code\/validate|referral-click)$/,
  /^\/api\/superadmin\/login$/,
  /^\/api\/modules$/,                          // GET only — writes are super-admin (method-checked below)
  /^\/api\/recruitment\/public\//, /^\/api\/recruitment\/offer\/(view|respond|file|pdf)$/, // careers page + tokenised offer letters
  /^\/api\/contact-inquiries$/, /^\/api\/demo-requests(\/slots)?$/, /^\/api\/women-applications$/,
  /^\/api\/(blog|glossary)(\/categories|\/:slug)?$/,
  /^\/api\/v1\/meetings\/integrations\/google\/callback$/, // Google redirects the browser here; trust is the signed, expiring `state`
  /^\/api\/guides$/, /^\/api\/guides\/video\/:youtubeId$/, /^\/api\/media\/files\/:id$/, // website video gallery + cover images
];

const isPublic = (r: RouteDef) =>
  PUBLIC.some((rx) => rx.test(r.path)) && !(r.path === '/api/modules' && r.method !== 'get');
const routes = routeInventory();
const call = (client: any, r: RouteDef) => client[r.method](concretePath(r.path)).send({});

describe('Route inventory & auth coverage', () => {
  it('TC-ROUTES-001 discovers the full API surface (sanity check on the parser)', () => {
    expect(routes.length).toBeGreaterThan(850);
    expect(routes.some((r) => r.path === '/api/payroll/runs/:id/publish')).toBe(true);
    expect(routes.some((r) => r.path === '/api/auth/me')).toBe(true);
  });

  it('TC-ROUTES-002 @smoke every non-public endpoint rejects anonymous requests with 401', async () => {
    const leaks: string[] = [];
    for (const r of routes.filter((x) => !isPublic(x))) {
      const res = await call(api(), r);
      if (res.status !== 401) leaks.push(`${res.status} ${r.method.toUpperCase()} ${r.path} (${r.file})`);
    }
    expect(leaks).toEqual([]);
  });

  it('TC-ROUTES-003 every public endpoint is still reachable without a login (none 401)', async () => {
    const locked: string[] = [];
    for (const r of routes.filter(isPublic)) {
      const res = await call(api(), r);
      if (res.status === 401) locked.push(`${r.method.toUpperCase()} ${r.path}`);
    }
    expect(locked).toEqual([]);
  });

  it('TC-ROUTES-004 super-admin consoles reject a workspace owner token with 403', async () => {
    const owner = await createOwner();
    const consoles = routes.filter((r) =>
      /^\/api\/superadmin\//.test(r.path) && !/login$/.test(r.path) ||
      /^\/api\/(blog|glossary)\/admin/.test(r.path) || /^\/api\/internal-links\//.test(r.path) ||
      /^\/api\/(contact-inquiries|demo-requests|women-applications)\/admin/.test(r.path));
    expect(consoles.length).toBeGreaterThan(80);
    const allowed: string[] = [];
    for (const r of consoles) {
      const res = await call(as(owner.token), r);
      if (![403, 401].includes(res.status)) allowed.push(`${res.status} ${r.method.toUpperCase()} ${r.path}`);
    }
    expect(allowed).toEqual([]);
  });
});