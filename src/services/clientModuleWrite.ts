import mongoose, { ClientSession } from "mongoose";

let standaloneWarningShown = false;

/**
 * Client-module writes: use transactions on replica sets/Atlas and ordinary
 * Mongoose writes on standalone MongoDB. Decide BEFORE executing any writes;
 * never replay a partially executed callback after a database error.
 * Standalone mode intentionally has no multi-document rollback guarantee.
 */
export async function clientModuleWrite<T>(
  fn: (session: ClientSession | undefined) => Promise<T>,
): Promise<T> {
  const db = mongoose.connection.db;
  if (!db) throw new Error("MongoDB is not connected.");
  let hello: any;
  try {
    hello = await db.admin().command({ hello: 1 });
  } catch (error: any) {
    // Older servers may use the legacy handshake command. Authentication,
    // connectivity and other errors must propagate instead of enabling fallback.
    if (error?.code !== 59) throw error;
    hello = await db.admin().command({ isMaster: 1 });
  }
  if (hello.ok !== 1)
    throw new Error("Unable to determine MongoDB topology.");

  const replicated = Boolean(hello.setName) || hello.msg === "isdbgrid";
  if (!replicated) {
    if (!standaloneWarningShown) {
      console.warn(
        "[clients] Standalone MongoDB: saving without multi-document transactions. " +
          "Partial writes are possible if a later step fails. " +
          "Replica sets/Atlas automatically use transactions.",
      );
      standaloneWarningShown = true;
    }
    return fn(undefined);
  }
  if (hello.logicalSessionTimeoutMinutes == null)
    throw new Error("MongoDB deployment does not support sessions.");

  const session = await mongoose.startSession();
  try {
    // Keep driver transaction retry/rollback behaviour on supported deployments.
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}
