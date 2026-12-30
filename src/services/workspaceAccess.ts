import User from '../models/User';

/**
 * Workspace suspension (SuperAdmin). A suspended owner locks the whole workspace: the owner AND every team member are refused at
 * login and on every request. Nothing is deleted; restoring switches it all back on.
 */
export const SUSPENDED_BODY = {
  code: 'WORKSPACE_SUSPENDED',
  message: 'This workspace has been suspended. Please contact Cubigent support.',
};

const cache = new Map<string, { at: number; value: boolean }>();
const TTL = 15_000;

export async function isWorkspaceSuspended(workspaceId: unknown): Promise<boolean> {
  const key = String(workspaceId || '');
  if (!key) return false;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const owner: any = await User.findById(key).select('suspendedAt').lean();
  const value = !!owner?.suspendedAt;
  cache.set(key, { at: Date.now(), value });
  return value;
}

export function forgetSuspension(workspaceId?: unknown): void {
  if (workspaceId === undefined) cache.clear();
  else cache.delete(String(workspaceId));
}
