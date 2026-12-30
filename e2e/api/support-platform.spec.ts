import { test, expect } from '../support/fixtures';

test.describe('Support desk & platform admin', () => {
  test('TC-SUP-E2E-001 @smoke workspace raises a ticket; super admin replies and resolves', async ({ owner, superAdmin }) => {
    const t = (await (await owner.api.post('/api/support-tickets', { subject: 'Export broken', description: 'CSV hangs', category: 'Bug', priority: 'high' })).json()).ticket;
    const all = await (await superAdmin.api.get('/api/support-tickets', { workspaceId: owner.id })).json();
    expect(all.tickets.map((x: any) => x._id)).toContain(t._id);

    expect((await superAdmin.api.post(`/api/support-tickets/${t._id}/comments`, { message: 'Fix deployed' })).status()).toBe(201);
    expect((await superAdmin.api.put(`/api/support-tickets/${t._id}`, { status: 'resolved' })).status()).toBe(200);

    const detail = await (await owner.api.get(`/api/support-tickets/${t._id}`)).json();
    expect(detail.ticket.status).toBe('resolved');
    expect(detail.comments).toHaveLength(1);
    expect((await owner.api.put(`/api/support-tickets/${t._id}`, { subject: 'edit' })).status()).toBe(400);
  });

  test('TC-SUP-E2E-002 @regression super admin push notification reaches the targeted workspace', async ({ owner, superAdmin }) => {
    const res = await superAdmin.api.post('/api/superadmin/notifications', { recipientType: 'workspace-all', workspaceId: owner.id, title: 'Welcome aboard', message: 'Hi!' });
    expect(res.status()).toBe(201);
    const list = await (await owner.api.get('/api/notifications', { search: 'Welcome aboard' })).json();
    expect(list.total).toBe(1);
  });

  test('TC-SUP-E2E-003 @regression owners cannot reach super admin endpoints', async ({ owner }) => {
    expect((await owner.api.get('/api/superadmin/workspaces')).status()).toBe(403);
    expect((await owner.api.get('/api/blog/admin')).status()).toBe(403);
  });
});
