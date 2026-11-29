import { getConnectionForRenewal, loadPublishContext, markConnectionExpired, readTokenKeys, saveRenewedToken } from "@bytereel/db";
import type { Db } from "mongodb";
import { instagramRefresherFromEnv } from "./provider";
import { renewConnection, type RenewalDeps, type RenewOutcome } from "./token-renewal";

// F32: the real dependencies of the token renewal (server only): MongoDB, the token keys from the
// environment, and the real Instagram (or the stand-in on the test server).

export function renewalDeps(db: Db): RenewalDeps {
  return {
    store: { save: (input) => saveRenewedToken(db, input), expire: (input) => markConnectionExpired(db, input) },
    refresher: () => {
      const setup = instagramRefresherFromEnv(db, process.env);
      return setup.ok ? { ok: true, refresher: setup.refresher } : { ok: false, problems: setup.problems };
    },
    keys: () => readTokenKeys(process.env),
  };
}

/** The daily job: re-read one connection and renew it if due. */
export async function renewConnectionById(db: Db, input: { id: string; ownerId: string }): Promise<RenewOutcome> {
  const connection = await getConnectionForRenewal(db, input);
  if (!connection) return "skipped";
  return renewConnection(connection, renewalDeps(db));
}

/**
 * The publish job, before it posts: renew the APPROVED connection's token if it has fewer than 10 days
 * left (covers days the daily job didn't run). Never throws for Instagram problems; the approval
 * re-check that follows reads the connection again (an `expired` one fails with INSTAGRAM_TOKEN_EXPIRED).
 */
export async function renewForPublishJob(db: Db, input: { jobId: string; attempt: number }): Promise<RenewOutcome> {
  const ctx = await loadPublishContext(db, input);
  if (!ctx) return "skipped";
  return renewConnectionById(db, { id: ctx.post.approval.connectionId.toHexString(), ownerId: ctx.post.ownerId.toHexString() });
}
