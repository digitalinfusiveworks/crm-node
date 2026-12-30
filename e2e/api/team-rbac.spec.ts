import { test, expect } from '../support/fixtures';
import { leadPayload } from '../../tests/helpers/data';

const READ = { read: true, write: false, update: false, delete: false };

test.describe('Team & role-based access', () => {
  test('TC-TEAM-E2E-001 @smoke owner invites a member who logs in with role permissions', async ({ owner }) => {
    const m = await owner.addMember({ name: 'Read Only', permissions: { leads: READ } });
    const me = await (await m.api.get('/api/auth/me')).json();
    expect(me.user).toMatchObject({ accountType: 'member', status: 'active' });
    expect((await m.api.get('/api/leads')).status()).toBe(200);
    expect((await m.api.post('/api/leads', leadPayload())).status()).toBe(403);
    expect((await m.api.get('/api/deals')).status()).toBe(403);
  });

  test('TC-TEAM-E2E-002 @smoke suspending a member revokes access immediately; reactivating restores it', async ({ owner }) => {
    const m = await owner.addMember({ permissions: { leads: READ } });
    expect((await owner.api.patch(`/api/team/${m.id}/suspend`)).status()).toBe(200);
    expect((await m.api.get('/api/auth/me')).status()).toBe(403);
    expect((await owner.api.patch(`/api/team/${m.id}/activate`)).status()).toBe(200);
    expect((await m.api.get('/api/auth/me')).status()).toBe(200);
  });

  test('TC-TEAM-E2E-003 @regression updating a role propagates to its members', async ({ owner }) => {
    const m = await owner.addMember({ permissions: { leads: READ } });
    const roleId = (await (await m.api.get('/api/auth/me')).json()).user.role._id;
    expect((await m.api.get('/api/deals')).status()).toBe(403);
    expect((await owner.api.put(`/api/roles/${roleId}`, { permissions: [{ module: 'deals', permission: READ }] })).status()).toBe(200);
    expect((await m.api.get('/api/deals')).status()).toBe(200);
  });

  test('TC-TEAM-E2E-004 @regression workspaces are isolated from each other', async ({ owner, member, request }) => {
    const { signUpOwner } = await import('../support/fixtures');
    const other = await signUpOwner(request);
    const lead = await (await owner.api.post('/api/leads', leadPayload())).json();
    expect((await other.api.get(`/api/leads/${lead.lead._id}`)).status()).toBe(404);
    expect((await other.api.get('/api/team')).ok()).toBeTruthy();
    expect((await (await other.api.get('/api/team')).json()).members).toHaveLength(0);
    expect(member.id).toBeTruthy();
  });
});
