import type { EraseOutcome } from "@bytereel/db";

// Code review SHOULD 1 (F33): one account whose erase fails (R2 down, a database error) must not stop the
// erases of the accounts after it, day after day. The daily job runs each erase through this: a failure is
// logged (the error's name only, never personal data), recorded on the request + audited, and counted as
// `failed`; the run goes on, and the next daily run tries that account again.

export type EraseResult = { outcome: EraseOutcome; filesDeleted: number };

export async function eraseOrRecordFailure(
  requestId: string,
  deps: { erase: (requestId: string) => Promise<EraseResult>; recordFailure: (requestId: string, error: unknown) => Promise<void>; log?: (message: string) => void },
): Promise<EraseResult> {
  const log = deps.log ?? ((m: string) => console.error(m));
  try {
    return await deps.erase(requestId);
  } catch (error) {
    log(`Account erase ${requestId} failed (${error instanceof Error ? error.name : "Error"}); it is tried again at the next daily run.`);
    await deps.recordFailure(requestId, error).catch(() => log(`Account erase ${requestId}: the failure could not be recorded either.`));
    return { outcome: "failed", filesDeleted: 0 };
  }
}
