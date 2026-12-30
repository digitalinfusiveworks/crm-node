/**
 * Cross-cutting services: in-app notifications (activity + super admin push),
 * record watching, global search and the S3-backed file storage service.
 */
import Notification from '../../src/models/Notification';
import FileAsset from '../../src/models/FileAsset';
import { api, as } from '../helpers/api';
import { createOwner, createMember, createSuperAdmin, missingId, FULL, READ_ONLY } from '../helpers/factories';
import { leadPayload, dealPayload } from '../helpers/data';
import { createActivityNotification } from '../../src/services/notificationService';
import { putFakeObject, deleteObject } from '../mocks/s3Service';
import { pingRecipients } from '../../src/realtime/socket';

describe('Notifications (/api/notifications)', () => {
  async function notify(workspaceId: string, recipients: string[], title = 'Hello', extra: Record<string, any> = {}) {
    return createActivityNotification({ workspaceId, baseRecipientIds: recipients, event: 'test', title, message: `${title} body`, ...extra });
  }

  it('TC-NOTIF-001 @smoke lists my notifications with unread state; mark one / all read', async () => {
    const owner = await createOwner();
    const n1 = await notify(owner.id, [owner.id], 'First');
    await notify(owner.id, [owner.id], 'Second');
    expect((await as(owner.token).get('/api/notifications/unread-count')).body.unreadCount).toBe(2);

    const list = await as(owner.token).get('/api/notifications');
    expect(list.body).toMatchObject({ total: 2 });
    expect(list.body.notifications.every((n: any) => n.read === false)).toBe(true);

    await as(owner.token).put(`/api/notifications/${n1!._id}/read`).expect(200);
    expect((await as(owner.token).get('/api/notifications/unread-count')).body.unreadCount).toBe(1);
    expect((await as(owner.token).get('/api/notifications?status=read')).body.total).toBe(1);

    const all = await as(owner.token).put('/api/notifications/read-all');
    expect(all.body.markedCount).toBe(1);
    expect((await as(owner.token).put('/api/notifications/read-all')).body.markedCount).toBe(0);
  });

  it('TC-NOTIF-002 the actor is never notified about their own action; pings go out over socket', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    expect(await notify(owner.id, [owner.id], 'Self', { actorId: owner.id })).toBeNull();
    await notify(owner.id, [m.id, owner.id], 'Both', { actorId: owner.id });
    expect(pingRecipients).toHaveBeenCalledWith({ recipientType: 'user', recipientIds: [m.id] });
  });

  it("TC-NOTIF-003 users never see someone else's notifications, nor mark them read", async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const n = await notify(owner.id, [owner.id], 'Private');
    expect((await as(m.token).get('/api/notifications')).body.total).toBe(0);
    expect((await as(m.token).put(`/api/notifications/${n!._id}/read`)).status).toBe(404);
  });

  it('TC-NOTIF-004 filters by module, search text and date; validates inputs', async () => {
    const owner = await createOwner();
    await notify(owner.id, [owner.id], 'Lead thing', { module: 'lead', entityId: missingId() });
    await notify(owner.id, [owner.id], 'General thing');
    expect((await as(owner.token).get('/api/notifications?modules=lead')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/notifications?modules=general')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/notifications?search=general')).body.total).toBe(1);
    expect((await as(owner.token).get('/api/notifications?modules=pizza')).status).toBe(400);
    expect((await as(owner.token).get('/api/notifications?status=maybe')).status).toBe(400);
    expect((await as(owner.token).get('/api/notifications?from=nope')).status).toBe(400);
    expect((await as(owner.token).get('/api/notifications?from=2026-06-10&to=2026-06-01')).status).toBe(400);
  });

  it('TC-NOTIF-005 watching a record adds you to its activity notifications', async () => {
    const owner = await createOwner();
    const watcher = await createMember(owner, { permissions: { leads: FULL } });
    const lead = (await as(owner.token).post('/api/leads').send(leadPayload())).body.lead;
    expect((await as(watcher.token).post('/api/notifications/watch').send({ module: 'lead', entityId: lead._id })).body.watching).toBe(true);
    expect((await as(watcher.token).get(`/api/notifications/watch/lead/${lead._id}`)).body.watching).toBe(true);

    await as(owner.token).post(`/api/leads/${lead._id}/convert`).expect(200);
    expect(JSON.stringify((await as(watcher.token).get('/api/notifications')).body)).toContain('Lead converted to a deal');

    expect((await as(watcher.token).delete(`/api/notifications/watch/lead/${lead._id}`)).body.watching).toBe(false);
    expect((await as(watcher.token).post('/api/notifications/watch').send({ module: 'invoice', entityId: lead._id })).status).toBe(400);
  });

  it('TC-NOTIF-006 super admins cannot use workspace notification endpoints', async () => {
    const sa = await createSuperAdmin();
    expect((await as(sa.token).get('/api/notifications')).status).toBe(403);
    expect((await api().get('/api/notifications')).status).toBe(401);
  });
});

describe('Super admin push notifications (/api/superadmin/notifications)', () => {
  it('TC-PUSH-001 @smoke broadcast reaches every workspace user', async () => {
    const sa = await createSuperAdmin();
    const a = await createOwner();
    const m = await createMember(await createOwner());
    const res = await as(sa.token).post('/api/superadmin/notifications').send({ recipientType: 'broadcast-all', title: 'Maintenance', message: 'Sunday 2am' });
    expect(res.status).toBe(201);
    expect((await as(a.token).get('/api/notifications')).body.total).toBe(1);
    expect((await as(m.token).get('/api/notifications')).body.total).toBe(1);
    expect((await as(sa.token).get('/api/superadmin/notifications')).body.total).toBe(1);
  });

  it('TC-PUSH-002 workspace-all / selected-workspaces only reach the targeted workspaces', async () => {
    const sa = await createSuperAdmin();
    const a = await createOwner();
    const aMember = await createMember(a);
    const b = await createOwner();
    const c = await createOwner();
    await as(sa.token).post('/api/superadmin/notifications').send({ recipientType: 'workspace-all', workspaceId: a.id, title: 'A only', message: 'x' }).expect(201);
    await as(sa.token).post('/api/superadmin/notifications').send({ recipientType: 'selected-workspaces', targetWorkspaceIds: [b.id], title: 'B only', message: 'x' }).expect(201);
    expect((await as(aMember.token).get('/api/notifications')).body.notifications.map((n: any) => n.title)).toEqual(['A only']);
    expect((await as(b.token).get('/api/notifications')).body.notifications.map((n: any) => n.title)).toEqual(['B only']);
    expect((await as(c.token).get('/api/notifications')).body.total).toBe(0);
  });

  it.each([
    [{ recipientType: 'broadcast-all', title: 'x' }, 400],
    [{ recipientType: 'everyone', title: 'x', message: 'y' }, 400],
    [{ recipientType: 'workspace-all', title: 'x', message: 'y' }, 400],
    [{ recipientType: 'workspace-all', workspaceId: '000000000000000000000000', title: 'x', message: 'y' }, 404],
    [{ recipientType: 'selected-workspaces', targetWorkspaceIds: [], title: 'x', message: 'y' }, 400],
    [{ recipientType: 'selected-workspaces', targetWorkspaceIds: ['nope'], title: 'x', message: 'y' }, 400],
  ])('TC-PUSH-003 validation %j → %s', async (body, status) => {
    const sa = await createSuperAdmin();
    expect((await as(sa.token).post('/api/superadmin/notifications').send(body)).status).toBe(status);
    expect(await Notification.countDocuments()).toBe(0);
  });

  it('TC-PUSH-004 only super admins can push', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/superadmin/notifications').send({ recipientType: 'broadcast-all', title: 'x', message: 'y' })).status).toBe(403);
  });
});

describe('Global search (GET /api/search)', () => {
  it('TC-SRCH-001 @smoke searches leads, deals, tickets and clients in one call, newest first', async () => {
    const owner = await createOwner();
    await as(owner.token).post('/api/leads').send(leadPayload({ name: 'Zenith Lead', company: 'Zenith Corp' }));
    await as(owner.token).post('/api/deals').send(dealPayload({ company: 'Zenith Corp' }));
    await as(owner.token).post('/api/support-tickets').send({ subject: 'Zenith export bug', description: 'd', category: 'Bug' });
    await as(owner.token).post('/api/clients').send({ companyName: 'Zenith Corp' });
    const res = await as(owner.token).get('/api/search?q=zenith');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(4);
    expect(new Set(res.body.results.map((r: any) => r.type))).toEqual(new Set(['lead', 'deal', 'ticket', 'client']));
  });

  it('TC-SRCH-002 restricts by types, enforces min length, escapes regex', async () => {
    const owner = await createOwner();
    await as(owner.token).post('/api/leads').send(leadPayload({ name: 'Zenith (APAC)' }));
    expect((await as(owner.token).get('/api/search?q=z')).status).toBe(400);
    expect((await as(owner.token).get('/api/search?q=zenith&types=deal')).body.total).toBe(0);
    expect((await as(owner.token).get('/api/search?q=zenith&types=nothing')).status).toBe(400);
    expect((await as(owner.token).get('/api/search?q=(APAC)')).body.total).toBe(1);
  });

  it("TC-SRCH-003 never returns another workspace's records or team members", async () => {
    const owner = await createOwner();
    const other = await createOwner();
    await as(other.token).post('/api/leads').send(leadPayload({ name: 'Secret Lead' }));
    await createMember(owner, { name: 'Secret Person' });
    expect((await as(owner.token).get('/api/search?q=secret')).body.total).toBe(0);
  });

  it('TC-SRCH-004 members only search modules they can read, and only records they can see', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { leads: READ_ONLY } });
    await as(owner.token).post('/api/leads').send(leadPayload({ name: 'Owner Lead Zeta' }));
    await as(owner.token).post('/api/leads').send(leadPayload({ name: 'Mine Zeta', assignedToId: m.id, assignedToModel: 'TeamMember' }));
    await as(owner.token).post('/api/deals').send(dealPayload({ company: 'Zeta Deal' }));
    const res = await as(m.token).get('/api/search?q=zeta');
    expect(res.body.results.map((r: any) => r.type)).toEqual(['lead']);
    expect(res.body.total).toBe(1);
  });

  // KNOWN BUG — the Client entry in SEARCH_MODULES has no permissionModule,
  // so members WITHOUT clients:read still get client records from search,
  // even though GET /api/clients would 403 them.
  it.failing('TC-SRCH-005 [BUG] search hides clients from members without clients:read', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { permissions: { leads: READ_ONLY } });
    await as(owner.token).post('/api/clients').send({ companyName: 'Hidden Client Co' });
    expect((await as(m.token).get('/api/search?q=hidden')).body.total).toBe(0);
  });

  // KNOWN BUG — requested types are lower-cased, but the registry key is
  // "appointmentForm", so ?types=appointmentForm can never match (400).
  it.failing('TC-SRCH-006 [BUG] types=appointmentForm is accepted', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/search?q=demo&types=appointmentForm')).status).toBe(200);
  });
});

describe('File storage (/api/files)', () => {
  async function requestUpload(token: string, body: Record<string, any> = {}) {
    return as(token).post('/api/files/upload-url').send({ module: 'clientDocument', fileName: 'Contract.pdf', mimeType: 'application/pdf', sizeBytes: 2048, ...body });
  }

  it('TC-FILE-001 @smoke upload-url → (client PUTs to S3) → confirm → list → download URL → delete', async () => {
    const owner = await createOwner();
    const entityId = missingId();
    const up = await requestUpload(owner.token, { entityId });
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ fileId: expect.any(String), uploadUrl: expect.stringContaining('X-Amz-Signature=put'), expiresIn: 300 });
    expect(up.body.key).toMatch(new RegExp(`^keywordsfly/${owner.id}/clientDocument/${entityId}/`));

    expect((await as(owner.token).post(`/api/files/${up.body.fileId}/confirm`)).status).toBe(400); // nothing uploaded yet
    putFakeObject(up.body.key, 2100, 'application/pdf');
    const conf = await as(owner.token).post(`/api/files/${up.body.fileId}/confirm`);
    expect(conf.body.file).toMatchObject({ status: 'confirmed', sizeBytes: 2100 });

    expect((await as(owner.token).get(`/api/files?module=clientDocument&entityId=${entityId}`)).body.files).toHaveLength(1);
    const url = await as(owner.token).get(`/api/files/${up.body.fileId}/url`);
    expect(url.body).toMatchObject({ url: expect.stringContaining('X-Amz-Signature=get'), expiresIn: 600 });

    await as(owner.token).delete(`/api/files/${up.body.fileId}`).expect(200);
    expect(deleteObject).toHaveBeenCalledWith(up.body.key);
    expect((await FileAsset.findById(up.body.fileId))!.status).toBe('deleted');
    expect((await as(owner.token).get(`/api/files/${up.body.fileId}/url`)).status).toBe(404);
  });

  it.each([
    [{ module: undefined }, 'module, fileName, mimeType and sizeBytes are required'],
    [{ sizeBytes: '2048' }, 'module, fileName, mimeType and sizeBytes are required'],
    [{ module: 'invoices' }, 'Unknown file module: invoices'],
    [{ module: 'avatar' }, 'File type application/pdf is not allowed for avatar'],
    [{ sizeBytes: 21 * 1024 * 1024 }, 'File exceeds the 20MB limit for clientDocument'],
  ])('TC-FILE-002 upload-url validation %j', async (o, message) => {
    const owner = await createOwner();
    const res = await requestUpload(owner.token, o);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });

  it.failing('TC-FILE-002b [GAP] a non-ObjectId entityId should be a 400, not a 500', async () => {
    const owner = await createOwner();
    expect((await requestUpload(owner.token, { entityId: 'client123' })).status).toBe(400);
  });

  it('TC-FILE-003 confirm re-validates what actually landed in S3 (never trusts the client)', async () => {
    const owner = await createOwner();
    const up = await requestUpload(owner.token, { module: 'avatar', fileName: 'me.png', mimeType: 'image/png', sizeBytes: 100 });
    putFakeObject(up.body.key, 50 * 1024 * 1024, 'image/png');
    const res = await as(owner.token).post(`/api/files/${up.body.fileId}/confirm`);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('File exceeds the 5MB limit for avatar');
  });

  it("TC-FILE-004 files are scoped to the workspace; super admins can't use this service", async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const up = await requestUpload(owner.token);
    putFakeObject(up.body.key, 10, 'application/pdf');
    await as(owner.token).post(`/api/files/${up.body.fileId}/confirm`).expect(200);
    expect((await as(m.token).get(`/api/files/${up.body.fileId}/url`)).status).toBe(200); // same workspace
    const stranger = await createOwner();
    expect((await as(stranger.token).get(`/api/files/${up.body.fileId}/url`)).status).toBe(404);
    expect((await as(stranger.token).delete(`/api/files/${up.body.fileId}`)).status).toBe(404);
    expect((await as(stranger.token).get('/api/files')).body.files).toHaveLength(0);
    expect((await as((await createSuperAdmin()).token).post('/api/files/upload-url').send({})).status).toBe(403);
  });
});
