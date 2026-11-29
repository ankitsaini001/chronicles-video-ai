import { type Db, ObjectId } from "mongodb";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { INSTAGRAM_CONNECTIONS_COLLECTION, type InstagramConnectionDocument } from "./instagram-connections";
import { INSTAGRAM_RECONNECT_NOTIFICATION, insertNotifications, newNotification } from "./notifications";
import type { EncryptedToken } from "./token-crypto";

// F32: keeping the Instagram token alive (ARCHITECTURE §17.6; DATABASE.md §4.21). Instagram's long-lived
// token lasts about 60 days and can be renewed once it is at least 24 hours old. A daily job (Inngest cron
// `refresh-instagram-tokens`) and the publish job (before it posts) renew a token that has fewer than 10
// days left. These are the database halves; the call to Instagram is apps/web/lib/instagram/token-renewal.ts.
//
// Safe when two callers race (the cron and a publish job at the same moment): both writes are CONDITIONAL
// on the token they started from (its ciphertext and IV) and on the connection still being `active`, so
// the loser changes nothing (it just re-reads). A reconnect in between also makes them change nothing.
// The token is never logged, audited or returned.

export const RENEWAL_RULES = {
  /** Renew when fewer than this many ms are left. */
  renewWhenLeftMs: 10 * 24 * 60 * 60_000,
  /** Instagram only renews a token that is at least 24 hours old. */
  minAgeMs: 24 * 60 * 60_000,
  /** At most this many connections per daily run (Inngest allows 1,000 steps per run). */
  batch: 900,
} as const;

/** Why a connection became `expired`: Instagram refused the token (code 190), or its end has passed. */
export type ExpiryReason = "token_invalid" | "token_past_end";

const connections = (db: Db) => db.collection<InstagramConnectionDocument>(INSTAGRAM_CONNECTIONS_COLLECTION);

/** Is this connection's token due for renewal now (active, a token, < 10 days left, > 24 h old)? */
export function isRenewalDue(connection: Pick<InstagramConnectionDocument, "status" | "accessToken" | "tokenExpiresAt" | "lastRefreshedAt">, now: Date): boolean {
  if (connection.status !== "active" || !connection.accessToken) return false;
  const left = connection.tokenExpiresAt.getTime() - now.getTime();
  return left < RENEWAL_RULES.renewWhenLeftMs && now.getTime() - connection.lastRefreshedAt.getTime() >= RENEWAL_RULES.minAgeMs;
}

/**
 * The daily job's list: every `active` connection with a token that ends within 10 days (including ones
 * already past their end, which are marked expired without calling Instagram). Ids only (the index
 * `{ status, tokenExpiresAt }`, F28). The 24-hour rule is checked per connection.
 */
export async function findConnectionsDueForRenewal(db: Db, now: Date): Promise<{ id: string; ownerId: string }[]> {
  const found = await connections(db)
    .find({ status: "active", accessToken: { $exists: true }, tokenExpiresAt: { $lt: new Date(now.getTime() + RENEWAL_RULES.renewWhenLeftMs) } }, { projection: { _id: 1, ownerId: 1 } })
    .sort({ tokenExpiresAt: 1 })
    // One step per connection + find-due: stay under Inngest's 1,000 steps per run (code review NICE 3);
    // any left over are taken the next day (soonest end first).
    .limit(RENEWAL_RULES.batch)
    .toArray();
  return found.map((c) => ({ id: c._id.toHexString(), ownerId: c.ownerId.toHexString() }));
}

/** One connection by id and owner (the job steps re-read it; null when gone). */
export async function getConnectionForRenewal(db: Db, input: { id: string; ownerId: string }): Promise<InstagramConnectionDocument | null> {
  if (!/^[0-9a-f]{24}$/.test(input.id) || !/^[0-9a-f]{24}$/.test(input.ownerId)) return null;
  return connections(db).findOne({ _id: new ObjectId(input.id), ownerId: new ObjectId(input.ownerId) });
}

/** The filter "still the connection and token we started from". */
function sameToken(connection: InstagramConnectionDocument) {
  return {
    _id: connection._id,
    ownerId: connection.ownerId,
    igUserId: connection.igUserId,
    status: "active" as const,
    "accessToken.ciphertext": connection.accessToken?.ciphertext ?? "",
    "accessToken.iv": connection.accessToken?.iv ?? "",
  };
}

/**
 * Save a renewed token (already encrypted, bound to `${ownerId}:${igUserId}`), its new end and
 * `lastRefreshedAt`, + audit `instagram.token_refreshed`, in ONE transaction. False (nothing written)
 * when the connection changed meanwhile (another caller renewed it first, a reconnect, a disconnect).
 */
export async function saveRenewedToken(db: Db, input: { connection: InstagramConnectionDocument; accessToken: EncryptedToken; tokenExpiresAt: Date; now: Date }): Promise<boolean> {
  if (!input.connection.accessToken) return false;
  const session = db.client.startSession();
  let saved = false;
  try {
    await session.withTransaction(async () => {
      saved = false;
      const result = await connections(db).updateOne(
        sameToken(input.connection),
        { $set: { accessToken: input.accessToken, tokenExpiresAt: input.tokenExpiresAt, lastRefreshedAt: input.now } },
        { session },
      );
      if (result.modifiedCount !== 1) return;
      await db.collection(AUDIT_LOGS_COLLECTION).insertOne(
        {
          schemaVersion: 1,
          actorId: input.connection.ownerId,
          action: "instagram.token_refreshed",
          subject: { type: "instagramConnection", id: input.connection._id },
          data: { igUserId: input.connection.igUserId, tokenExpiresAt: input.tokenExpiresAt, by: "system" },
          at: input.now,
        },
        { session },
      );
      saved = true;
    });
  } finally {
    await session.endSession();
  }
  return saved;
}

/**
 * The token stopped working: connection → `expired`, ONE `instagram_reconnect` notification and audit
 * `instagram.token_expired`, in ONE transaction. Only while the connection is still `active` with the
 * token we checked, so it happens once per expiry (the daily job never repeats it) and never overwrites
 * a reconnect. Posts are NOT touched ("paused, nothing lost"): a scheduled post fails at its time with
 * INSTAGRAM_TOKEN_EXPIRED, and reconnecting the same account keeps its approval (Try again posts).
 */
export async function markConnectionExpired(db: Db, input: { connection: InstagramConnectionDocument; reason: ExpiryReason; now: Date }): Promise<boolean> {
  if (!input.connection.accessToken) return false;
  const session = db.client.startSession();
  let marked = false;
  try {
    await session.withTransaction(async () => {
      marked = false;
      const result = await connections(db).updateOne(sameToken(input.connection), { $set: { status: "expired" } }, { session });
      if (result.modifiedCount !== 1) return;
      const words = INSTAGRAM_RECONNECT_NOTIFICATION(input.connection.username);
      await insertNotifications(db, session, [newNotification({ ownerId: input.connection.ownerId, type: "instagram_reconnect", projectId: null, postId: null, ...words, now: input.now })]);
      await db.collection(AUDIT_LOGS_COLLECTION).insertOne(
        {
          schemaVersion: 1,
          actorId: input.connection.ownerId,
          action: "instagram.token_expired",
          subject: { type: "instagramConnection", id: input.connection._id },
          data: { igUserId: input.connection.igUserId, reason: input.reason, by: "system" },
          at: input.now,
        },
        { session },
      );
      marked = true;
    });
  } finally {
    await session.endSession();
  }
  return marked;
}
