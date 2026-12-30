/**
 * Test-data factories. Each one writes a realistic record straight to the DB
 * and (for accounts) returns a JWT minted by the app's own `signToken`, so a
 * test can start from "a verified owner exists" without replaying signup.
 *
 * Signup/login themselves are exercised end to end in auth.test.ts.
 *
 * Passwords are pre-hashed once at a low bcrypt cost and written with
 * insertMany (which skips the pre-save hashing hook) — this keeps the suite
 * fast while bcrypt.compare() in the login flow still works normally.
 */
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import User from '../../src/models/User';
import TeamMember from '../../src/models/TeamMember';
import Role from '../../src/models/Role';
import SuperAdmin from '../../src/models/SuperAdmin';
import { signToken } from '../../src/controllers/auth';
import { buildFullPermissions, normalizePermissions } from '../../src/config/modules';
import { DEFAULT_PASSWORD, uniqueEmail } from './data';

let cachedHash: string | null = null;
function passwordHash(): string {
  if (!cachedHash) cachedHash = bcrypt.hashSync(DEFAULT_PASSWORD, 4);
  return cachedHash;
}
function hashFor(password: string): string {
  return password === DEFAULT_PASSWORD ? passwordHash() : bcrypt.hashSync(password, 4);
}

export type Perm = { read?: boolean; write?: boolean; update?: boolean; delete?: boolean };
export type PermissionMap = Record<string, Perm>;

export const FULL: Perm = { read: true, write: true, update: true, delete: true };
export const READ_ONLY: Perm = { read: true, write: false, update: false, delete: false };

export interface OwnerCtx {
  user: any;
  id: string;
  token: string;
  email: string;
}

export async function createOwner(overrides: Record<string, any> = {}): Promise<OwnerCtx> {
  const { password = DEFAULT_PASSWORD, ...rest } = overrides;
  const [user] = await User.insertMany([
    {
      name: 'Olivia Owner',
      jobTitle: 'Founder',
      email: uniqueEmail('owner'),
      password: hashFor(password),
      phone: '+91 9876543210',
      isVerified: true,
      onboardingComplete: true,
      company: { name: 'Acme Pvt Ltd', industry: 'Software', size: '11-50' },
      ...rest,
    },
  ]);
  const id = String(user._id);
  return { user, id, token: signToken(id, { accountType: 'owner' }), email: user.email };
}

export async function createRole(
  workspaceId: string,
  opts: { name?: string; accessLevel?: 'Admin' | 'Manager' | 'Executive'; permissions?: PermissionMap | 'full' } = {},
) {
  const permissions =
    opts.permissions === 'full'
      ? await buildFullPermissions()
      : await normalizePermissions(
          Object.entries(opts.permissions ?? {}).map(([module, permission]) => ({ module, permission })),
        );
  return Role.create({
    workspaceId,
    name: opts.name ?? `Role ${new mongoose.Types.ObjectId().toString().slice(-6)}`,
    accessLevel: opts.accessLevel ?? 'Executive',
    permissions,
  });
}

export interface MemberCtx {
  member: any;
  id: string;
  token: string;
  email: string;
  role: any;
}

/**
 * Creates an active, password-credentialed team member in `owner`'s workspace.
 * `permissions` drives the member's effective (resolved) permissions; pass
 * `accessLevel: 'Admin'` for a workspace admin who bypasses module checks.
 */
export async function createMember(
  owner: OwnerCtx | string,
  opts: {
    accessLevel?: 'Admin' | 'Manager' | 'Executive';
    permissions?: PermissionMap | 'full';
    status?: 'pending' | 'active' | 'suspended' | 'archived';
    reportingManager?: string;
    reportingManagerModel?: 'User' | 'TeamMember';
    name?: string;
    email?: string;
    password?: string;
    firstLogin?: boolean;
    role?: any;
    isEmployee?: boolean;
  } = {},
): Promise<MemberCtx> {
  const workspaceId = typeof owner === 'string' ? owner : owner.id;
  const role =
    opts.role ??
    (await createRole(workspaceId, {
      accessLevel: opts.accessLevel ?? 'Executive',
      permissions: opts.permissions ?? (opts.accessLevel === 'Admin' ? 'full' : {}),
    }));
  const [member] = await TeamMember.insertMany([
    {
      invitedBy: workspaceId,
      name: opts.name ?? 'Manny Member',
      email: opts.email ?? uniqueEmail('member'),
      role: role._id,
      accessType: 'role',
      permissions: role.permissions,
      status: opts.status ?? 'active',
      isEmployee: opts.isEmployee ?? false,
      credentialType: 'password',
      tempPassword: hashFor(opts.password ?? DEFAULT_PASSWORD),
      firstLogin: opts.firstLogin ?? false,
      reportingManager: opts.reportingManager ?? null,
      reportingManagerModel: opts.reportingManager ? opts.reportingManagerModel ?? 'TeamMember' : null,
    },
  ]);
  const id = String(member._id);
  return {
    member,
    id,
    role,
    email: member.email,
    token: signToken(id, { accountType: 'member', role: String(role._id), invitedBy: workspaceId }),
  };
}

export interface SuperAdminCtx {
  admin: any;
  id: string;
  token: string;
  email: string;
}

export async function createSuperAdmin(overrides: Record<string, any> = {}): Promise<SuperAdminCtx> {
  const { password = DEFAULT_PASSWORD, ...rest } = overrides;
  const [admin] = await SuperAdmin.insertMany([
    { name: 'Sam Superadmin', email: uniqueEmail('superadmin'), password: hashFor(password), ...rest },
  ]);
  const id = String(admin._id);
  return { admin, id, email: admin.email, token: signToken(id, { accountType: 'superadmin' }) };
}

/** A syntactically valid ObjectId that matches nothing. */
export const missingId = (): string => new mongoose.Types.ObjectId().toString();
