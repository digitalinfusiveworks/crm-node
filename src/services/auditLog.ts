// D-31: Audit Logging Service
import { AuditLog } from '../models/AuditLog';
import { Request } from 'express';

interface AuditLogEntry {
  workspaceId: string;
  userId?: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  changes?: {
    before?: any;
    after?: any;
  };
  ipAddress?: string;
  userAgent?: string;
  status?: 'SUCCESS' | 'FAILED';
  errorMessage?: string;
}

/**
 * D-31: Extract IP address from request
 */
function getClientIP(req: Request): string {
  return (
    (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() ||
    (req.headers['x-real-ip'] as string) ||
    req.socket.remoteAddress ||
    'unknown'
  );
}

/**
 * D-31: Log audit event
 */
export async function logAuditEvent(entry: AuditLogEntry): Promise<void> {
  try {
    const auditLog = new AuditLog({
      workspaceId: entry.workspaceId,
      userId: entry.userId,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      changes: entry.changes,
      ipAddress: entry.ipAddress,
      userAgent: entry.userAgent,
      status: entry.status || 'SUCCESS',
      errorMessage: entry.errorMessage,
      timestamp: new Date(),
    });

    await auditLog.save();
  } catch (error) {
    console.error('Failed to log audit event:', error);
    // Don't throw - audit logging should not break the main flow
  }
}

/**
 * D-31: Log from HTTP request context
 */
export async function logFromRequest(req: Request, entry: Omit<AuditLogEntry, 'ipAddress' | 'userAgent'>): Promise<void> {
  return logAuditEvent({
    ...entry,
    ipAddress: getClientIP(req),
    userAgent: req.get('user-agent'),
  });
}

/**
 * D-31: Log login event
 */
export async function logLogin(
  req: Request,
  workspaceId: string,
  userId: string,
  success: boolean = true
): Promise<void> {
  return logFromRequest(req, {
    workspaceId,
    userId,
    action: 'LOGIN',
    status: success ? 'SUCCESS' : 'FAILED',
    errorMessage: success ? undefined : 'Invalid credentials',
  });
}

/**
 * D-31: Log logout event
 */
export async function logLogout(req: Request, workspaceId: string, userId: string): Promise<void> {
  return logFromRequest(req, {
    workspaceId,
    userId,
    action: 'LOGOUT',
  });
}

/**
 * D-31: Log password change
 */
export async function logPasswordChange(
  req: Request,
  workspaceId: string,
  userId: string
): Promise<void> {
  return logFromRequest(req, {
    workspaceId,
    userId,
    action: 'PASSWORD_CHANGED',
  });
}

/**
 * D-31: Log permission change
 */
export async function logPermissionChange(
  req: Request,
  workspaceId: string,
  userId: string,
  targetUserId: string,
  changes: any
): Promise<void> {
  return logFromRequest(req, {
    workspaceId,
    userId,
    action: 'PERMISSION_CHANGED',
    resourceType: 'User',
    resourceId: targetUserId,
    changes: {
      before: changes.before,
      after: changes.after,
    },
  });
}

/**
 * D-31: Log user deletion
 */
export async function logUserDeletion(
  req: Request,
  workspaceId: string,
  deletedBy: string,
  deletedUserId: string
): Promise<void> {
  return logFromRequest(req, {
    workspaceId,
    userId: deletedBy,
    action: 'USER_DELETED',
    resourceType: 'User',
    resourceId: deletedUserId,
  });
}

/**
 * D-31: Log data export
 */
export async function logDataExport(
  req: Request,
  workspaceId: string,
  userId: string,
  dataType: string
): Promise<void> {
  return logFromRequest(req, {
    workspaceId,
    userId,
    action: 'DATA_EXPORTED',
    resourceType: dataType,
  });
}

/**
 * D-31: Get audit logs for workspace
 */
export async function getAuditLogs(
  workspaceId: string,
  filters: {
    userId?: string;
    action?: string;
    resourceType?: string;
    days?: number;
  } = {},
  limit: number = 100,
  skip: number = 0
) {
  const query: any = { workspaceId };

  if (filters.userId) query.userId = filters.userId;
  if (filters.action) query.action = filters.action;
  if (filters.resourceType) query.resourceType = filters.resourceType;

  if (filters.days) {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - filters.days);
    query.timestamp = { $gte: startDate };
  }

  const logs = await AuditLog.find(query)
    .sort({ timestamp: -1 })
    .limit(limit)
    .skip(skip)
    .lean();

  const total = await AuditLog.countDocuments(query);

  return {
    logs,
    total,
    limit,
    skip,
  };
}

/**
 * D-31: Search audit logs
 */
export async function searchAuditLogs(
  workspaceId: string,
  searchTerm: string,
  limit: number = 50
) {
  return AuditLog.find(
    {
      workspaceId,
      $text: { $search: searchTerm },
    },
    { score: { $meta: 'textScore' } }
  )
    .sort({ score: { $meta: 'textScore' } })
    .limit(limit)
    .lean();
}
