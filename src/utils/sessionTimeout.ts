// D-28: Session Timeout Management
import { LoginSession } from '../models/LoginSession';

const SESSION_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes of inactivity

/**
 * D-28: Create new login session
 */
export async function createLoginSession(
  workspaceId: string,
  userId: string,
  ipAddress: string,
  userAgent: string,
  deviceFingerprint: string
): Promise<string> {
  const session = new LoginSession({
    workspaceId,
    userId,
    ipAddress,
    userAgent,
    deviceFingerprint,
    expiresAt: new Date(Date.now() + SESSION_EXPIRY_MS),
    lastActivityAt: new Date(),
  });

  await session.save();
  return session._id.toString();
}

/**
 * D-28: Check if session is still valid
 */
export async function isSessionValid(sessionId: string): Promise<boolean> {
  const session = await LoginSession.findById(sessionId);

  if (!session) return false;
  if (!session.isActive) return false;
  if (session.revokedAt) return false;

  // Check expiry
  if (session.expiresAt && session.expiresAt < new Date()) {
    return false;
  }

  // Check inactivity
  const inactivityMs = Date.now() - session.lastActivityAt.getTime();
  if (inactivityMs > INACTIVITY_TIMEOUT_MS) {
    // Session expired due to inactivity
    await LoginSession.updateOne(
      { _id: sessionId },
      { $set: { isActive: false, revokedAt: new Date() } }
    );
    return false;
  }

  return true;
}

/**
 * D-28: Update last activity time
 */
export async function updateSessionActivity(sessionId: string): Promise<void> {
  await LoginSession.updateOne(
    { _id: sessionId },
    { $set: { lastActivityAt: new Date() } }
  );
}

/**
 * D-28: Revoke specific session
 */
export async function revokeSession(sessionId: string): Promise<void> {
  await LoginSession.updateOne(
    { _id: sessionId },
    {
      $set: {
        isActive: false,
        revokedAt: new Date()
      }
    }
  );
}

/**
 * D-28: Revoke all sessions for user
 */
export async function revokeAllUserSessions(userId: string, workspaceId: string): Promise<number> {
  const result = await LoginSession.updateMany(
    { userId, workspaceId, isActive: true },
    {
      $set: {
        isActive: false,
        revokedAt: new Date()
      }
    }
  );

  return result.modifiedCount;
}

/**
 * D-28: Get active sessions for user
 */
export async function getActiveSessions(userId: string, workspaceId: string) {
  return await LoginSession.find({
    userId,
    workspaceId,
    isActive: true,
    revokedAt: { $exists: false }
  }).select('-__v');
}

/**
 * D-28: Get session time remaining (in seconds)
 */
export async function getSessionTimeRemaining(sessionId: string): Promise<number | null> {
  const session = await LoginSession.findById(sessionId);

  if (!session || !session.expiresAt) return null;

  const remaining = session.expiresAt.getTime() - Date.now();
  return Math.max(0, Math.ceil(remaining / 1000));
}
