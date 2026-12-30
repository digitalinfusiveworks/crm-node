/**
 * Playwright fixtures — the reusable building blocks for API *and* UI specs.
 *
 *   import { test, expect } from '../support/fixtures';
 *   test('…', async ({ owner, member, superAdmin, anon }) => { … });
 *
 * Every fixture provisions a brand-new, fully isolated workspace through the
 * real public API (signup → OTP → onboarding), so specs can run in parallel
 * and in any order. Frontend UI specs can reuse `owner.token` to seed
 * localStorage, or `owner.email`/`owner.password` to log in through the UI.
 */
import { test as base, expect, APIRequestContext } from '@playwright/test';
import { ApiClient } from './api-client';
import { readOtp, closeDb } from './db';
import { SUPERADMIN } from './env';
import { registerPayload, companyPayload, businessPayload, uniqueEmail, DEFAULT_PASSWORD } from '../../tests/helpers/data';

export interface Account {
  id: string;
  email: string;
  password: string;
  token: string;
  api: ApiClient;
}

export interface OwnerAccount extends Account {
  /** Creates a role (by permission map) and invites + logs in a member under this owner. */
  addMember(opts?: { name?: string; accessLevel?: 'Admin' | 'Manager' | 'Executive'; permissions?: Record<string, Partial<Record<'read' | 'write' | 'update' | 'delete', boolean>>>; reportingManager?: { id: string; model: 'User' | 'TeamMember' } }): Promise<Account>;
}

export async function signUpOwner(request: APIRequestContext, overrides: Record<string, any> = {}): Promise<OwnerAccount> {
  const anon = new ApiClient(request);
  const payload = registerPayload(overrides);
  const reg = await anon.post('/api/auth/register', payload);
  expect(reg.status(), await reg.text()).toBe(201);
  const otp = await readOtp(payload.email);
  const verified = await anon.post('/api/auth/verify-otp', { email: payload.email, otp });
  expect(verified.status()).toBe(200);
  const { token, user } = await verified.json();
  const api = anon.as(token);
  expect((await api.post('/api/auth/profile/company', companyPayload())).status()).toBe(200);
  expect((await api.post('/api/auth/profile/business', businessPayload())).status()).toBe(200);

  const owner: OwnerAccount = {
    id: String(user.id),
    email: payload.email,
    password: payload.password,
    token,
    api,
    async addMember(opts = {}) {
      const perms = Object.entries(opts.permissions ?? {}).map(([module, permission]) => ({ module, permission }));
      const role = await api.post('/api/roles', { name: `Role ${uniqueEmail('r').split('@')[0]}`, accessLevel: opts.accessLevel ?? 'Executive', permissions: perms });
      expect(role.status(), await role.text()).toBe(201);
      const email = uniqueEmail('member');
      const invite = await api.post('/api/team/invite', {
        name: opts.name ?? 'Meera Member', email, role: (await role.json()).role._id, accessType: 'role',
        credentialType: 'password', tempPassword: DEFAULT_PASSWORD,
        ...(opts.reportingManager ? { reportingManager: opts.reportingManager.id, reportingManagerModel: opts.reportingManager.model } : {}),
      });
      expect(invite.status(), await invite.text()).toBe(201);
      const login = await anon.post('/api/auth/login', { email, password: DEFAULT_PASSWORD });
      expect(login.status()).toBe(200);
      const body = await login.json();
      // Invited members must replace their temporary password before using the app (D-09): do it here.
      const final = `${DEFAULT_PASSWORD}x`;
      const changed = await anon.as(body.token).post('/api/auth/change-password', { currentPassword: DEFAULT_PASSWORD, newPassword: final });
      expect(changed.status(), await changed.text()).toBe(200);
      const token = (await changed.json()).token;
      return { id: String(body.user.id), email, password: final, token, api: anon.as(token) };
    },
  };
  return owner;
}

type Fixtures = {
  anon: ApiClient;
  owner: OwnerAccount;
  member: Account;
  superAdmin: Account;
};

export const test = base.extend<Fixtures, { dbConnection: void }>({
  // Close the shared Mongo connection when each worker finishes.
  dbConnection: [async ({}, use) => { await use(); await closeDb(); }, { scope: 'worker', auto: true }],

  anon: async ({ request }, use) => {
    await use(new ApiClient(request));
  },

  owner: async ({ request }, use) => {
    await use(await signUpOwner(request));
  },

  /** An Executive member with full Leads/Deals access, reporting to the owner. */
  member: async ({ owner }, use) => {
    const full = { read: true, write: true, update: true, delete: true };
    await use(await owner.addMember({ permissions: { leads: full, deals: full }, reportingManager: { id: owner.id, model: 'User' } }));
  },

  superAdmin: async ({ request }, use) => {
    const anon = new ApiClient(request);
    const res = await anon.post('/api/superadmin/login', { email: SUPERADMIN.email, password: SUPERADMIN.password });
    expect(res.status(), 'super admin is seeded by e2e/server.ts').toBe(200);
    const body = await res.json();
    await use({ id: String(body.admin.id), email: SUPERADMIN.email, password: SUPERADMIN.password, token: body.token, api: anon.as(body.token) });
  },
});

export { expect };
