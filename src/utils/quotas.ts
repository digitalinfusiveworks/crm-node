/**
 * Plan quota checks — DELIBERATE STUB.
 *
 * There is no subscription / entitlement / plan code in this backend yet (a
 * 'billing' key exists in MODULE_SEEDS and is unused). Rather than let the
 * Projects module ship with no caps at all, or invent a half-entitlement
 * system inside its controllers, every quota decision is funnelled through
 * these three functions over a hardcoded plan table.
 *
 * When the real entitlement service lands, THESE FUNCTIONS change and no
 * controller does. That is the whole point of the indirection — see
 * PROJECT_MANAGEMENT_PLAN.md §9.
 *
 * Numbers come from the pricing sheet:
 *   Free — 1 project (archived ones count), 100 active tasks, no time tracking
 *   Paid — unlimited projects and tasks, time tracking on
 */

import Project from '../models/Project';
import { getEntitlements, planLimitsEnforced } from '../services/entitlementService';

import type { PlanTier } from '../config/plans';
export type { PlanTier };

export interface PlanLimits {
  maxProjects:     number | null; // null = unlimited
  maxActiveTasks:  number | null;
  timeTracking:    boolean;
  exportEnabled:   boolean;
  storageBytes:    number | null;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const PLAN_LIMITS: Record<PlanTier, PlanLimits> = {
  free:       { maxProjects: 1,    maxActiveTasks: 100,  timeTracking: false, exportEnabled: false, storageBytes: 500 * MB },
  base:       { maxProjects: null, maxActiveTasks: null, timeTracking: true,  exportEnabled: true,  storageBytes: 1 * GB   },
  starter:    { maxProjects: null, maxActiveTasks: null, timeTracking: true,  exportEnabled: true,  storageBytes: 2 * GB   },
  growth:     { maxProjects: null, maxActiveTasks: null, timeTracking: true,  exportEnabled: true,  storageBytes: 10 * GB  },
  business:   { maxProjects: null, maxActiveTasks: null, timeTracking: true,  exportEnabled: true,  storageBytes: 50 * GB  },
  enterprise: { maxProjects: null, maxActiveTasks: null, timeTracking: true,  exportEnabled: true,  storageBytes: null     },
};

/**
 * Thrown by the assert* helpers. Controllers catch it and turn it into a 403
 * carrying `code` so the frontend can show a specific upgrade prompt rather
 * than a generic "forbidden".
 */
export class QuotaExceededError extends Error {
  code: string;
  details: Record<string, any>;
  constructor(code: string, message: string, details: Record<string, any> = {}) {
    super(message);
    this.name = 'QuotaExceededError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Resolve a workspace's plan.
 *
 * STUB: no subscription record exists yet, so every workspace currently
 * resolves to the most permissive tier. This is on purpose — gating real
 * customers on a plan table nobody has subscribed to would lock everyone out.
 * Replace the body, not the signature.
 */
export async function getPlanForWorkspace(workspaceId: string): Promise<PlanLimits> {
  // Until ENFORCE_PLAN_LIMITS=true nobody is capped (see services/entitlementService.ts).
  if (!planLimitsEnforced()) return PLAN_LIMITS.enterprise;
  const ent = await getEntitlements(workspaceId);
  const l = ent.limits;
  return {
    maxProjects:    l.maxProjects,
    maxActiveTasks: l.maxActiveTasks,
    timeTracking:   l.timeTracking,
    exportEnabled:  l.exportEnabled,
    storageBytes:   l.storageBytes,
  };
}

/**
 * Archived projects still count toward the cap — archiving does not free a
 * slot. Deleted ones do not.
 */
export async function assertProjectQuota(workspaceId: string): Promise<void> {
  const plan = await getPlanForWorkspace(workspaceId);
  if (plan.maxProjects === null) return;

  const used = await Project.countDocuments({ workspaceId, isDeleted: false });
  if (used >= plan.maxProjects) {
    throw new QuotaExceededError(
      'PROJECT_LIMIT_REACHED',
      `Your plan includes ${plan.maxProjects} project${plan.maxProjects === 1 ? '' : 's'}, including archived ones.`,
      { used, limit: plan.maxProjects },
    );
  }
}

/**
 * "Active" = any task whose statusCategory is not 'done', so the cap throttles
 * scope rather than history — a workspace can close hundreds of tasks over a
 * year and stay inside it.
 *
 * Takes the count as an argument instead of querying, so this file doesn't
 * import the Task model (which doesn't exist yet) and the Tasks module can
 * decide how to count.
 */
export async function assertTaskQuota(workspaceId: string, currentActiveTasks: number): Promise<void> {
  const plan = await getPlanForWorkspace(workspaceId);
  if (plan.maxActiveTasks === null) return;

  if (currentActiveTasks >= plan.maxActiveTasks) {
    throw new QuotaExceededError(
      'TASK_LIMIT_REACHED',
      `Your plan includes ${plan.maxActiveTasks} active tasks. Complete or delete some to add more.`,
      { used: currentActiveTasks, limit: plan.maxActiveTasks },
    );
  }
}

/**
 * Checked at upload-URL time, never at confirm — telling someone they're out
 * of space after they've waited for a 40MB upload is a bad way to deliver it.
 */
export async function assertStorageQuota(
  workspaceId: string,
  usedBytes: number,
  incomingBytes: number,
): Promise<void> {
  const plan = await getPlanForWorkspace(workspaceId);
  if (plan.storageBytes === null) return;

  if (usedBytes + incomingBytes > plan.storageBytes) {
    throw new QuotaExceededError(
      'STORAGE_LIMIT_REACHED',
      'This upload would exceed your plan’s storage allowance.',
      { used: usedBytes, incoming: incomingBytes, limit: plan.storageBytes },
    );
  }
}

export async function isTimeTrackingEnabled(workspaceId: string): Promise<boolean> {
  return (await getPlanForWorkspace(workspaceId)).timeTracking;
}

export async function isExportEnabled(workspaceId: string): Promise<boolean> {
  return (await getPlanForWorkspace(workspaceId)).exportEnabled;
}
