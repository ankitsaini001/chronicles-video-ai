import { deleteInstagramForDeletion, eraseAccount, ownersPendingDeletion, recordEraseFailure, type EraseOutcome } from "@bytereel/db";
import type { Db } from "mongodb";
import { storageFromEnv } from "../video/storage";
import { eraseOrRecordFailure, type EraseResult } from "./erase-safe";

// F33: the real dependencies of the day-30 erase (server only; DATABASE.md §6.7 step 4), used by the
// daily Inngest job. The files go through the R2 store's guarded `deleteUserFolder`, which only ever
// deletes exactly `users/<24 hex>/`. If R2 isn't set up, the erase throws BEFORE anything is deleted
// (Inngest retries; the next day's run tries again), so MongoDB records are never erased while the
// files stay behind.

/** Erase one due account (re-reads the request; safe to repeat). */
export async function eraseAccountById(db: Db, requestId: string): Promise<{ outcome: EraseOutcome; filesDeleted: number }> {
  const storage = storageFromEnv();
  if (!storage.ok) throw new Error(`File storage is not set up, so the account can't be erased yet: ${storage.problem}`);
  return eraseAccount(db, requestId, { deleteFiles: (ownerId) => storage.store.deleteUserFolder(ownerId) });
}

/** The daily job's step: erase one account; a failure is recorded and counted, never thrown (SHOULD 1). */
export function eraseAccountSafely(db: Db, requestId: string): Promise<EraseResult> {
  return eraseOrRecordFailure(requestId, { erase: (id) => eraseAccountById(db, id), recordFailure: (id, error) => recordEraseFailure(db, id, error) });
}

/** Instagram connections left behind by a deletion (e.g. the delete right after B3 failed): deleted now. */
export async function cleanUpPendingDeletions(db: Db): Promise<number> {
  let deleted = 0;
  for (const ownerId of await ownersPendingDeletion(db)) if (await deleteInstagramForDeletion(db, ownerId)) deleted++;
  return deleted;
}
