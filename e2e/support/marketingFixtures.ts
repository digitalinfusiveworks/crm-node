/**
 * Fixtures for the Marketing e2e specs. Workspaces and members are provisioned straight into the e2e database with the repo's own
 * factories (the same ones the Jest suites use) — so these specs do not depend on the sign-up / OTP / onboarding screens — while
 * EVERY Marketing request still goes over HTTP to the real server Playwright boots.
 */
import { test as base, APIRequestContext } from '@playwright/test';
import mongoose from 'mongoose';
import { ApiClient } from './api-client';
import { JWT_SECRET, MONGO_DB, MONGO_URI } from './env';
// A normal import, not `await import()`: Playwright only compiles TypeScript that is loaded this way.
import * as factories from '../../tests/helpers/factories';

export interface Acct {
  id: string;
  token: string;
  request: APIRequestContext;
  api: ApiClient;
  addMember(opts?: { name?: string; accessLevel?: 'Admin' | 'Manager' | 'Executive'; permissions?: Record<string, Partial<Record<'read' | 'write' | 'update' | 'delete', boolean>>> }): Promise<Acct>;
}

async function connect() {
  process.env.JWT_SECRET = JWT_SECRET; // tokens must verify against the e2e server's secret
  if (mongoose.connection.readyState === 0) await mongoose.connect(MONGO_URI, { dbName: MONGO_DB });
}
const wrap = (request: APIRequestContext, ctx: { id?: string; token: string; user?: any }, owner?: any, f?: any): Acct => ({
  id: String(ctx.id ?? ctx.user?._id ?? ctx.user?.id), token: ctx.token, request, api: new ApiClient(request, ctx.token),
  addMember: async (opts = {}) => wrap(request, await f.createMember(owner ?? ctx, { accessLevel: opts.accessLevel, permissions: opts.permissions ?? {}, name: opts.name }), owner ?? ctx, f),
});

export async function newWorkspace(request: APIRequestContext): Promise<Acct> {
  await connect();
  const o = await factories.createOwner();
  return wrap(request, o, o, factories);
}

export const test = base.extend<{ owner: Acct; other: Acct }>({
  owner: async ({ request }, use) => { await use(await newWorkspace(request)); },
  other: async ({ request }, use) => { await use(await newWorkspace(request)); },
});
export { expect } from '@playwright/test';

/** One authenticated call as a given account; returns the raw Playwright response. */
export const authed = (acct: Acct, method: 'get' | 'post' | 'patch' | 'delete', url: string, opts: { data?: unknown; headers?: Record<string, string> } = {}) =>
  (acct.request as any)[method](url, { headers: { Authorization: `Bearer ${acct.token}`, ...(opts.headers ?? {}) }, ...(opts.data !== undefined ? { data: opts.data } : {}) });
