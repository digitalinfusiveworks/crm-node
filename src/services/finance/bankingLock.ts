import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Types } from 'mongoose';
import { BankDecision, BankStatement, BankWriteLock } from '../../models/Banking';

export class BankingBusyError extends Error {
  constructor() { super('Banking is busy. Please retry in a moment.'); }
}

let indexes: Promise<unknown> | undefined;
export async function withBankingLock<T>(workspaceId: Types.ObjectId, action: () => Promise<T>) {
  indexes ??= Promise.all([BankStatement.createIndexes(), BankDecision.createIndexes()])
    .catch(error => { indexes = undefined; throw error; });
  await indexes;
  const key = String(workspaceId);
  const owner = randomUUID();
  const waitUntil = Date.now() + 5000;
  const expiry = () => new Date(Date.now() + 120000);
  while (true) {
    try {
      const row = await BankWriteLock.findOneAndUpdate(
        { _id: key, expiresAt: { $lte: new Date() } },
        { $set: { owner, expiresAt: expiry() } },
        { upsert: true, returnDocument: 'after' },
      ).lean();
      if (row?.owner === owner) break;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    if (Date.now() >= waitUntil) throw new BankingBusyError();
    await delay(60);
  }
  const timer = setInterval(() => {
    void BankWriteLock.updateOne({ _id: key, owner }, { $set: { expiresAt: expiry() } })
      .catch(error => console.error('[banking] Lock renewal failed:', error.message));
  }, 10000);
  timer.unref();
  try {
    return await action();
  } finally {
    clearInterval(timer);
    await BankWriteLock.deleteOne({ _id: key, owner }).catch(error =>
      console.error('[banking] Lock release failed:', error.message));
  }
}
