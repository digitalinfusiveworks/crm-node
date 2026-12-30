import http from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import { io as ioClient, Socket } from 'socket.io-client';
import { initSocket, getIO, pingRecipients } from '../../../src/realtime/socket';

describe('realtime/socket', () => {
  let server: http.Server;
  let url: string;
  const clients: Socket[] = [];

  beforeAll((done) => {
    server = http.createServer();
    initSocket(server);
    server.listen(0, () => {
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      done();
    });
  });

  afterAll((done) => {
    clients.forEach((c) => c.close());
    getIO()?.close();
    server.close(() => done());
  });

  const connect = (auth: Record<string, any>) =>
    new Promise<Socket>((resolve, reject) => {
      const c = ioClient(url, { auth, transports: ['websocket'], reconnection: false });
      clients.push(c);
      c.on('connect', () => resolve(c));
      c.on('connect_error', reject);
    });

  const token = (p: object) => jwt.sign(p, process.env.JWT_SECRET!);
  const nextNotification = (c: Socket) => new Promise((r) => c.once('notification:new', r));

  it('TC-UNIT-SOCK-001 rejects a handshake without a token', async () => {
    await expect(connect({})).rejects.toThrow('No token provided');
  });

  it('TC-UNIT-SOCK-002 rejects an invalid token', async () => {
    await expect(connect({ token: 'bad' })).rejects.toThrow('Invalid or expired token');
  });

  it('TC-UNIT-SOCK-003 delivers a user-targeted ping only to that user', async () => {
    const a = await connect({ token: token({ id: 'userA', accountType: 'owner' }) });
    const b = await connect({ token: token({ id: 'userB', accountType: 'owner' }) });
    const gotB = jest.fn();
    b.on('notification:new', gotB);
    const pa = nextNotification(a);
    pingRecipients({ recipientType: 'user', recipientIds: ['userA'] });
    await expect(pa).resolves.toEqual({ type: 'notification:new' });
    await new Promise((r) => setTimeout(r, 100));
    expect(gotB).not.toHaveBeenCalled();
  });

  it('TC-UNIT-SOCK-004 workspace-all reaches members of that workspace (via invitedBy)', async () => {
    const member = await connect({ token: token({ id: 'm1', accountType: 'member', invitedBy: 'ws9' }) });
    const p = nextNotification(member);
    pingRecipients({ recipientType: 'workspace-all', workspaceId: 'ws9' });
    await expect(p).resolves.toBeDefined();
  });

  it('TC-UNIT-SOCK-005 broadcast-all reaches a superadmin (no workspace)', async () => {
    const sa = await connect({ token: token({ id: 'sa', accountType: 'superadmin' }) });
    const p = nextNotification(sa);
    pingRecipients({ recipientType: 'broadcast-all' });
    await expect(p).resolves.toBeDefined();
  });

  it('TC-UNIT-SOCK-006 selected-workspaces fans out to each listed workspace', async () => {
    const o = await connect({ token: token({ id: 'wsX', accountType: 'owner' }) });
    const p = nextNotification(o);
    pingRecipients({ recipientType: 'selected-workspaces', targetWorkspaceIds: ['nope', 'wsX'] });
    await expect(p).resolves.toBeDefined();
  });
});
