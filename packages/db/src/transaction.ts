import type { ClientSession, Db } from "mongodb";

// One way to run an all-or-nothing change (DATABASE.md §7). MongoDB's withTransaction retries the whole
// callback on a temporary error (e.g. a write conflict with another transaction), so `work` must be safe to run
// again: it reads what it needs inside the transaction and keeps no state outside it. The result of the attempt
// that committed is returned; an error thrown by `work` (e.g. a refusal) aborts the transaction and is rethrown.
// Used by admin.ts (F34), password-reset.ts and settings.ts (F35).

export async function inTransaction<T>(db: Db, work: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = db.client.startSession();
  let result: T | undefined;
  try {
    await session.withTransaction(async () => {
      result = await work(session);
    });
  } finally {
    await session.endSession();
  }
  return result as T;
}
