import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { defaultFinanceConfiguration, FinanceConfiguration } from './configuration';
import { FinanceError } from './ledger';

const busy = () => new FinanceError(409, 'FINANCE_ISSUE_BUSY', 'Invoice or tax configuration is being updated. Retry shortly.');
const leaseLength = 120_000;
const expiresAt = () => new Date(Date.now() + leaseLength);

export async function withTaxWriteLock<T>(workspaceId: Types.ObjectId | string, action: (checkLease: () => Promise<void>) => Promise<T>) {
  const guard = randomUUID();
  try {
    await FinanceConfiguration.updateOne(
      { _id: workspaceId }, { $setOnInsert: { workspaceId, ...defaultFinanceConfiguration } }, { upsert: true },
    );
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  const acquired = await FinanceConfiguration.updateOne({
    _id: workspaceId,
    $or: [
      { issueGuard: { $exists: false } },
      { issueGuardExpiresAt: { $lte: new Date() } },
      // Opt-in migration only after all old backend processes have been stopped.
      ...(process.env.FINANCE_RECOVER_LEGACY_TAX_LOCKS === 'true'
        ? [{ issueGuardExpiresAt: { $exists: false } }] : []),
    ],
  }, { $set: { issueGuard: guard, issueGuardExpiresAt: expiresAt() } });
  if (!acquired.modifiedCount) throw busy();

  async function checkLease() {
    const result = await FinanceConfiguration.updateOne(
      { _id: workspaceId, issueGuard: guard, issueGuardExpiresAt: { $gt: new Date() } },
      { $set: { issueGuardExpiresAt: expiresAt() } },
    );
    if (!result.matchedCount) throw busy();
  }
  const timer = setInterval(() => {
    void checkLease().catch(error => console.error('[finance] tax lock renewal failed', error));
  }, 10_000);
  timer.unref();
  try {
    return await action(checkLease);
  } finally {
    clearInterval(timer);
    await FinanceConfiguration.updateOne(
      { _id: workspaceId, issueGuard: guard }, { $unset: { issueGuard: 1, issueGuardExpiresAt: 1 } },
    ).catch(error => console.error('[finance] tax lock release failed', error));
  }
}
