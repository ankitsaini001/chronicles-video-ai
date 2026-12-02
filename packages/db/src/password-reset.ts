import { createHash, randomBytes } from "node:crypto";
import { type ClientSession, type Db, ObjectId } from "mongodb";
import { AdminActionError, DAY_MS, istDayStart, IST_OFFSET_MS, toObjectId } from "./admin-common";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { USER_COLLECTION } from "./login-guard";
import { RATE_LIMITS_COLLECTION, type RateLimitDocument } from "./rate-limit";

// F35 password reset (docs/API.md §3.5, A6, A7, I7; DATABASE.md §4.4, §4.6, §4.16).
//
// A reset link is one row in Better Auth's `verification` collection:
//   { identifier: "reset-password:<sha256(token), base64url>", value: "<user id hex>", expiresAt: now + 1 h, createdAt, updatedAt, via }
// The token is 32 random bytes (base64url, 43 characters). Only its SHA-256 is stored (review NICE 7), so a
// copy of the database can't be used to reset anyone's password. The token itself exists only in the email or
// the admin's one-time answer: never in a log or the audit log. `via` ("email" | "admin") is ours, only for the
// `user.password_reset` audit entry; `value` stays the user id, as Better Auth would write it. Better Auth never
// reads these rows: only its own reset endpoints would, and they are disabled (our route handler serves A6/A7).
//
// - One live link per user. The admin's link (I7): one transaction deletes the older rows and inserts the new
//   one. The email's link (A7, review NICE 3): the new row is inserted first and the older rows are deleted
//   only AFTER the email was sent (`retireOlderResetLinks`); if sending fails (a timeout too), only the new row
//   is removed (`cancelResetLink`) and an older link keeps working.
// - Only `active` or `suspended` accounts get or use a link (a suspended person can set a password but still
//   can't log in until reactivated). Never `deleting`. The check is a guarded WRITE on the user inside the
//   transaction (review NICE 4: `status` in active/suspended, `updatedAt` set), so it conflicts with B3's
//   status write: one of the two waits and retries, and then sees the other's result. B3 also deletes the rows.
// - A6 `resetPasswordWithToken`: ONE transaction. The row is deleted first (one-time; an expired row is
//   deleted too), then the guarded user write (lock cleared), the password hash, EVERY session of the user
//   deleted, the user's other reset rows deleted, audit `user.password_reset { via }`.
// - The reset email has an app-wide daily cap (the admin's setting `settings.emails.resetPerDayApp`, default
//   `PASSWORD_RESET.emailsPerDay`; counted per India day, only for emails really sent): a counter in
//   `rateLimits` (`reset-email-day:app:<YYYY-MM-DD>`).

export const VERIFICATION_COLLECTION = "verification";
export const RESET_IDENTIFIER_PREFIX = "reset-password:";

export const PASSWORD_RESET = {
  /** How long a link works. */
  linkSeconds: 60 * 60,
  /** The DEFAULT app-wide reset emails per India (IST) day (Admin → Settings changes it, 0–100; Resend's free plan: 100 a day). */
  emailsPerDay: 50,
} as const;

export const RESET_MESSAGES = {
  SELF: "Use Settings → Change password.",
  DELETING: "This account is being deleted. Restore it first.",
  USER_NOT_FOUND: "User not found.",
  CHANGED: "This account changed meanwhile. Reload and try again.",
} as const;

export type ResetVia = "email" | "admin";

export interface ResetLinkDocument {
  _id: ObjectId;
  /** `reset-password:` + the token's SHA-256 (base64url). Never the token itself. */
  identifier: string;
  /** The user's id (hex), as Better Auth stores it. */
  value: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  via?: ResetVia;
}

type ResetUser = { _id: ObjectId; status?: string; role?: string };

/** 43 characters of base64url = 32 random bytes. Anything else is never looked up. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** The statuses that may get or use a link. */
const RESETTABLE = ["active", "suspended"] as const;

/** A new reset token: 32 random bytes, base64url (43 characters). */
export function newResetToken(): string {
  return randomBytes(32).toString("base64url");
}

export function isResetTokenShape(token: unknown): token is string {
  return typeof token === "string" && TOKEN_SHAPE.test(token);
}

/** The stored identifier for a token: `reset-password:` + SHA-256 of the token, base64url. */
export function resetIdentifier(token: string): string {
  return `${RESET_IDENTIFIER_PREFIX}${createHash("sha256").update(token, "utf8").digest("base64url")}`;
}

/** Only these accounts can get a link or use one. */
export function canResetPassword(status: unknown): boolean {
  return status === "active" || status === "suspended";
}

const links = (db: Db) => db.collection<ResetLinkDocument>(VERIFICATION_COLLECTION);
const users = (db: Db) => db.collection<ResetUser>(USER_COLLECTION);
const prefixFilter = { $regex: `^${RESET_IDENTIFIER_PREFIX}` };

async function inTransaction<T>(db: Db, work: (session: ClientSession) => Promise<T>): Promise<T> {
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

/**
 * The guarded write that stands for "this account may reset": only matches an `active` or `suspended` user,
 * and sets `updatedAt`, so it conflicts with any other write on the user (B3's `deleting`, I6, I16) in the
 * same moment. `extra` adds more fields to the same write (A6: the login lock cleared). True when it matched.
 */
async function claimResettableUser(db: Db, session: ClientSession, userId: ObjectId, now: Date, extra: Record<string, unknown> = {}): Promise<boolean> {
  const write = await db.collection(USER_COLLECTION).updateOne({ _id: userId, status: { $in: [...RESETTABLE] } }, { $set: { ...extra, updatedAt: now } }, { session });
  return write.matchedCount === 1;
}

/** Inserts a new reset row (in the given transaction). Returns the token ONCE. */
async function insertLink(db: Db, session: ClientSession, userId: ObjectId, via: ResetVia, now: Date): Promise<{ token: string; expiresAt: Date; rowId: ObjectId }> {
  const token = newResetToken();
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET.linkSeconds * 1000);
  const row: ResetLinkDocument = { _id: new ObjectId(), identifier: resetIdentifier(token), value: userId.toHexString(), expiresAt, createdAt: now, updatedAt: now, via };
  await links(db).insertOne(row, { session });
  return { token, expiresAt, rowId: row._id };
}

// ---------- A7: the reset email ----------

/** The account a reset email may go to (lowercased email), or null: unknown email, or not active/suspended. */
export async function findResetEmailRecipient(db: Db, email: string): Promise<{ id: ObjectId } | null> {
  const user = await users(db).findOne({ email }, { projection: { status: 1 } });
  return user && canResetPassword(user.status) ? { id: user._id } : null;
}

/**
 * A7: a new link for the email, in one transaction with the guarded user write. The older links are NOT
 * deleted here: `retireOlderResetLinks` does that once the email was sent. Null when the account can't get one
 * any more (deleting, gone). No audit here: `recordResetEmailSent` runs once it is sent.
 */
export async function createEmailResetLink(db: Db, input: { userId: ObjectId; now?: Date }): Promise<{ token: string; expiresAt: Date; rowId: ObjectId } | null> {
  const now = input.now ?? new Date();
  return inTransaction(db, async (session) => {
    if (!(await claimResettableUser(db, session, input.userId, now))) return null;
    return insertLink(db, session, input.userId, "email", now);
  });
}

/** The email was sent: the user's other reset rows are deleted (only the new link works). */
export async function retireOlderResetLinks(db: Db, input: { userId: ObjectId; keepRowId: ObjectId }): Promise<void> {
  await links(db).deleteMany({ value: input.userId.toHexString(), identifier: prefixFilter, _id: { $ne: input.keepRowId } });
}

/** The email could not be sent (a timeout too): only its new link is removed; an older link keeps working. */
export async function cancelResetLink(db: Db, rowId: ObjectId): Promise<void> {
  await links(db).deleteOne({ _id: rowId, identifier: prefixFilter });
}

/** Audit `user.password_reset_email_sent` (no email address, no token). */
export async function recordResetEmailSent(db: Db, input: { userId: ObjectId; now?: Date }): Promise<void> {
  const now = input.now ?? new Date();
  await db.collection(AUDIT_LOGS_COLLECTION).insertOne({ schemaVersion: 1, actorId: null, action: "user.password_reset_email_sent", subject: { type: "user", id: input.userId }, data: {}, at: now });
}

// ---------- The daily cap (app-wide, per India day) ----------

/** The counter for the India day of `now`, and when that day ends. */
export function resetEmailDay(now: Date): { key: string; endsAt: Date } {
  const start = istDayStart(now);
  const date = new Date(start.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  return { key: `reset-email-day:app:${date}`, endsAt: new Date(start.getTime() + DAY_MS) };
}

/** Reset emails sent so far this India day. */
export async function resetEmailsSentToday(db: Db, now: Date = new Date()): Promise<number> {
  const doc = await db.collection<RateLimitDocument>(RATE_LIMITS_COLLECTION).findOne({ _id: resetEmailDay(now).key });
  return doc?.count ?? 0;
}

/**
 * Takes one of today's places, atomically and only below the cap. `{ ok: false }` when the day is full.
 * Give it back with `releaseResetEmail` when the email could not be sent (the cap counts sent emails only).
 */
export async function reserveResetEmail(db: Db, now: Date = new Date(), cap: number = PASSWORD_RESET.emailsPerDay): Promise<{ ok: true; key: string } | { ok: false }> {
  const { key, endsAt } = resetEmailDay(now);
  const collection = db.collection<RateLimitDocument>(RATE_LIMITS_COLLECTION);
  // The filter only matches below the cap. At the cap, the upsert tries to insert the same _id and MongoDB
  // refuses it (E11000) = full. The first E11000 can also be two first emails of the day at the same
  // moment, so it is tried once more.
  const attempt = () => collection.findOneAndUpdate({ _id: key, count: { $lt: cap } }, { $inc: { count: 1 }, $setOnInsert: { expiresAt: endsAt } }, { upsert: true, returnDocument: "after" });
  for (let tries = 0; tries < 2; tries++) {
    try {
      const doc = await attempt();
      if (doc) return { ok: true, key };
    } catch (error) {
      if ((error as { code?: unknown }).code !== 11000) throw error;
    }
  }
  return { ok: false };
}

/** Gives back a place taken by `reserveResetEmail` (never below 0). */
export async function releaseResetEmail(db: Db, key: string): Promise<void> {
  await db.collection<RateLimitDocument>(RATE_LIMITS_COLLECTION).updateOne({ _id: key, count: { $gt: 0 } }, { $inc: { count: -1 } });
}

// ---------- I7: the admin's reset link ----------

/**
 * I7 (admins only; the API checks the role). Never your own account (`self`), never a `deleting` one
 * (`deleting`). ONE transaction (no email to wait for): the guarded user write, the older links deleted, the
 * new one inserted, audit `user.password_reset_link_created` (the admin as actor; no token). Returns the
 * token ONCE.
 */
export async function createAdminResetLink(db: Db, input: { adminId: string; userId: string; now?: Date }): Promise<{ token: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  const id = toObjectId(input.userId, RESET_MESSAGES.USER_NOT_FOUND);
  const adminId = toObjectId(input.adminId, RESET_MESSAGES.USER_NOT_FOUND);
  if (id.equals(adminId)) throw new AdminActionError("INVALID_STATE", RESET_MESSAGES.SELF, { reason: "self" });
  return inTransaction(db, async (session) => {
    if (!(await claimResettableUser(db, session, id, now))) {
      // Only to say why: the write matched nothing.
      const user = await users(db).findOne({ _id: id }, { session, projection: { status: 1 } });
      if (!user) throw new AdminActionError("NOT_FOUND", RESET_MESSAGES.USER_NOT_FOUND);
      if (user.status === "deleting") throw new AdminActionError("INVALID_STATE", RESET_MESSAGES.DELETING, { reason: "deleting" });
      throw new AdminActionError("INVALID_STATE", RESET_MESSAGES.CHANGED, { reason: "changed" });
    }
    await links(db).deleteMany({ value: id.toHexString(), identifier: prefixFilter }, { session });
    const link = await insertLink(db, session, id, "admin", now);
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne({ schemaVersion: 1, actorId: adminId, action: "user.password_reset_link_created", subject: { type: "user", id }, data: {}, at: now }, { session });
    return { token: link.token, expiresAt: link.expiresAt };
  });
}

/** I5: the user's open (unexpired) link, without the link itself. */
export async function openResetLinkOf(db: Db, userId: ObjectId, now: Date = new Date()): Promise<{ expiresAt: string } | null> {
  const row = await links(db).findOne({ value: userId.toHexString(), identifier: prefixFilter, expiresAt: { $gt: now } }, { sort: { expiresAt: -1 }, projection: { expiresAt: 1 } });
  return row ? { expiresAt: row.expiresAt.toISOString() } : null;
}

// ---------- A6: set the new password ----------

/** The reset page on load: does this link still work? (Read only: opening the page never uses it up.) */
export async function isResetTokenLive(db: Db, token: string, now: Date = new Date()): Promise<boolean> {
  if (!isResetTokenShape(token)) return false;
  const row = await links(db).findOne({ identifier: resetIdentifier(token) }, { projection: { value: 1, expiresAt: 1 } });
  if (!row || !(row.expiresAt instanceof Date) || row.expiresAt.getTime() <= now.getTime() || !/^[0-9a-f]{24}$/.test(row.value)) return false;
  const user = await users(db).findOne({ _id: new ObjectId(row.value) }, { projection: { status: 1 } });
  return Boolean(user && canResetPassword(user.status));
}

export type ResetPasswordOutcome = { ok: true; userId: ObjectId; via: ResetVia } | { ok: false };

/**
 * A6, ONE transaction (see the top of this file). `passwordHash` is the Better Auth (scrypt) hash, made
 * before the transaction. `{ ok: false }` = unknown, used or expired link, or an account that can't reset
 * (deleting, gone): nothing changed except that the row (if any) is deleted.
 */
export async function resetPasswordWithToken(db: Db, input: { token: string; passwordHash: string; now?: Date }): Promise<ResetPasswordOutcome> {
  const now = input.now ?? new Date();
  if (!isResetTokenShape(input.token)) return { ok: false };
  return inTransaction(db, async (session): Promise<ResetPasswordOutcome> => {
    // Deleted first: a second use (or two at the same moment) finds nothing.
    const row = await links(db).findOneAndDelete({ identifier: resetIdentifier(input.token) }, { session });
    if (!row || !(row.expiresAt instanceof Date) || row.expiresAt.getTime() <= now.getTime() || !/^[0-9a-f]{24}$/.test(row.value)) return { ok: false };
    const userId = new ObjectId(row.value);
    // The guarded user write first (lock cleared): a deleting or missing account changes nothing else.
    if (!(await claimResettableUser(db, session, userId, now, { failedLoginCount: 0, lockedUntil: null }))) return { ok: false };

    const credential = await db.collection("account").updateOne({ userId, providerId: "credential" }, { $set: { password: input.passwordHash, updatedAt: now } }, { session });
    if (credential.matchedCount === 0) {
      // Every V1 account has one (sign-up makes it); written the way Better Auth would, just in case.
      await db.collection("account").insertOne({ accountId: userId.toHexString(), providerId: "credential", userId, password: input.passwordHash, createdAt: now, updatedAt: now }, { session });
    }
    await db.collection("session").deleteMany({ userId }, { session });
    await links(db).deleteMany({ value: row.value, identifier: prefixFilter }, { session });
    const via: ResetVia = row.via === "email" ? "email" : "admin";
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne({ schemaVersion: 1, actorId: userId, action: "user.password_reset", subject: { type: "user", id: userId }, data: { via }, at: now }, { session });
    return { ok: true, userId, via };
  });
}
