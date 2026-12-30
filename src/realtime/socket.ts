import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';

// Real-time layer for the notification system. It is intentionally "dumb" —
// sockets only carry a small ping (e.g. "you have new notifications"); the
// actual data always comes from the REST endpoints in controllers/notification.ts.
// This means a dropped/reconnecting socket never loses anything: the client just
// re-fetches on reconnect (or on the next poll interval, which stays running as
// a fallback regardless of socket state).
//
// Rooms:
//  - `user:<id>`      — every authenticated socket joins its own user room
//  - `workspace:<id>` — owners/members also join their workspace room
//  - `broadcast-all`  — every authenticated socket joins this, for platform-wide sends

let io: SocketIOServer | null = null;

interface SocketAuthPayload {
  id: string;
  accountType?: string;
  invitedBy?: string;
}

export function initSocket(server: HttpServer): SocketIOServer {
  io = new SocketIOServer(server, {
    cors: {
      origin: true,
      credentials: true,
    },
  });

  io.use((socket: Socket, next) => {
    try {
      const token =
        (socket.handshake.auth && (socket.handshake.auth as any).token) ||
        (socket.handshake.headers.authorization?.startsWith('Bearer ')
          ? socket.handshake.headers.authorization.slice(7)
          : undefined);

      if (!token) {
        next(new Error('No token provided'));
        return;
      }

      const payload = jwt.verify(token, process.env.JWT_SECRET!) as SocketAuthPayload;
      const accountType = payload.accountType ?? 'owner';
      if (accountType === 'staff') {
        next(new Error('Not available for admin staff accounts'));
        return;
      }
      const workspaceId =
        accountType === 'superadmin'
          ? undefined
          : accountType === 'member'
          ? payload.invitedBy
          : payload.id;

      socket.data.userId = payload.id;
      socket.data.accountType = accountType;
      socket.data.workspaceId = workspaceId;
      next();
    } catch {
      next(new Error('Invalid or expired token'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const { userId, workspaceId } = socket.data as { userId: string; workspaceId?: string };
    socket.join(`user:${userId}`);
    if (workspaceId) socket.join(`workspace:${workspaceId}`);
    socket.join('broadcast-all');
  });

  return io;
}

export function getIO(): SocketIOServer | null {
  return io;
}

/**
 * Fires a lightweight "you have new notifications" ping at whoever a Notification
 * document targets. Never throws — a missing/uninitialized socket server (e.g. in
 * tests) just means real-time delivery is skipped; REST polling still covers it.
 */
export function pingRecipients(target: {
  recipientType: 'user' | 'explicit-list' | 'workspace-all' | 'selected-workspaces' | 'broadcast-all';
  recipientIds?: Array<string | { toString(): string }>;
  workspaceId?: string | { toString(): string } | null;
  targetWorkspaceIds?: Array<string | { toString(): string }>;
}): void {
  if (!io) return;
  const payload = { type: 'notification:new' };

  try {
    switch (target.recipientType) {
      case 'user':
      case 'explicit-list':
        for (const id of target.recipientIds ?? []) {
          io.to(`user:${id.toString()}`).emit('notification:new', payload);
        }
        break;
      case 'workspace-all':
        if (target.workspaceId) {
          io.to(`workspace:${target.workspaceId.toString()}`).emit('notification:new', payload);
        }
        break;
      case 'selected-workspaces':
        for (const wsId of target.targetWorkspaceIds ?? []) {
          io.to(`workspace:${wsId.toString()}`).emit('notification:new', payload);
        }
        break;
      case 'broadcast-all':
        io.to('broadcast-all').emit('notification:new', payload);
        break;
    }
  } catch (err) {
    console.error('[socket/pingRecipients]', err);
  }
}
