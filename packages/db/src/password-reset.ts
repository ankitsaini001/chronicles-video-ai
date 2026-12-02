import { randomBytes } from "node:crypto";
import { type ClientSession, type Db, ObjectId } from "mongodb";
import { AdminActionError, DAY_MS, istDayStart, IST_OFFSET_MS, toObjectId } from "./admin-common";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { USER_COLLECTION } from "./login-guard";
import { RATE_LIMITS_COLLECTION, type RateLimitDocument } from "./rate-limit";

// F35 password reset (docs/API.md §3.5, A6, A7, I7; DATABASE.md §4.4, §4.6, §4.16).
//
// A reset link is one row in Better Auth's `verification` collection:
//   { identifier: "reset-password:<token>", value: "<user id hex>", expiresAt: now + 1 h, createdAt, updatedAt, via }
// The token is 32 random bytes (base64url, 43 characters). It is only ever in the row, the email or the
// admin's one-time answer: never in a log or the audit log. `via` ("email" | "admin") is ours, only for the
// `user.password_reset` audit entry; `value` stays the user id, as Better Auth itself would write it.
//
// - One live link per user: creating a link (email or admin) deletes the user's older reset rows in the same
//   transaction.
// - Only `active` or `suspended` accounts get a link (a suspended person can set a password but still can't
//   log in until reactivated). Never `deleting` (B3 also deletes the rows when an account is closed).
// - A6 `resetPasswordWithToken`: ONE transaction. The row is deleted first (one-time; an expired row is
//   deleted too), the user must still be `active`/`suspended`, then the password hash is written, EVERY
//   session of the user is deleted, the login lock is cleared and `user.password_reset { via }` is audited.
// - The reset email has an app-wide daily cap (`PASSWORD_RESET.emailsPerDay`, counted per India day, only
//   for emails really sent): a counter in `rateLimits` (`reset-email-day:app:<YYYY-MM-DD>`).

export const VERIFICATION_COLLECTION = "verification";
export const RESET_IDENTIFIER_PREFIX = "reset-password:";

export const PASSWORD_RESET = {
  /** How long a link works. */
  linkSeconds: 60 * 60,
  /** App-wide reset emails per India (IST) day; stays well inside Resend's free plan (100 a day). */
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

/** A new reset token: 32 random bytes, base64url (43 characters). */
export function newResetToken(): string {
  return randomBytes(32).toString("base64url");
}

export function isResetTokenShape(token: unknown): token is string {
  return typeof token === "string" && TOKEN_SHAPE.test(token);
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

/** In a transaction: the user's older reset rows deleted, the new one inserted. */
async function replaceLink(db: Db, session: ClientSession, userId: ObjectId, via: ResetVia, now: Date): Promise<{ token: string; expiresAt: Date; rowId: ObjectId }> {
  const token = newResetToken();
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET.linkSeconds * 1000);
  const row: ResetLinkDocument = { _id: new ObjectId(), identifier: `${RESET_IDENTIFIER_PREFIX}${token}`, value: userId.toHexString(), expiresAt, createdAt: now, updatedAt: now, via };
  await links(db).deleteMany({ value: userId.toHexString(), identifier: prefixFilter }, { session });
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
 * A7: a new link for the email (older ones deleted), in one transaction that re-checks the status.
 * Null when the account can't get one any more. No audit here: `recordResetEmailSent` runs once it is sent.
 */
export async function createEmailResetLink(db: Db, input: { userId: ObjectId; now?: Date }): Promise<{ token: string; expiresAt: Date; rowId: ObjectId } | null> {
  const now = input.now ?? new Date();
  return inTransaction(db, async (session) => {
    const user = await users(db).findOne({ _id: input.userId }, { session, projection: { status: 1 } });
    if (!user || !canResetPassword(user.status)) return null;
    return replaceLink(db, session, input.userId, "email", now);
  });
}

/** The email could not be sent: its link is removed again (nobody has it). */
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
 * (`deleting`). ONE transaction: the status re-checked, the older links deleted, the new one inserted, audit
 * `user.password_reset_link_created` (the admin as actor; no token). Returns the token ONCE.
 */
export async function createAdminResetLink(db: Db, input: { adminId: string; userId: string; now?: Date }): Promise<{ token: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  const id = toObjectId(input.userId, RESET_MESSAGES.USER_NOT_FOUND);
  const adminId = toObjectId(input.adminId, RESET_MESSAGES.USER_NOT_FOUND);
  if (id.equals(adminId)) throw new AdminActionError("INVALID_STATE", RESET_MESSAGES.SELF, { reason: "self" });
  const current = await users(db).findOne({ _id: id }, { projection: { status: 1 } });
  if (!current) throw new AdminActionError("NOT_FOUND", RESET_MESSAGES.USER_NOT_FOUND);
  if (current.status === "deleting") throw new AdminActionError("INVALID_STATE", RESET_MESSAGES.DELETING, { reason: "deleting" });
  return inTransaction(db, async (session) => {
    const user = await users(db).findOne({ _id: id }, { session, projection: { status: 1 } });
    if (!user) throw new AdminActionError("NOT_FOUND", RESET_MESSAGES.USER_NOT_FOUND);
    if (user.status === "deleting") throw new AdminActionError("INVALID_STATE", RESET_MESSAGES.DELETING, { reason: "deleting" });
    if (!canResetPassword(user.status)) throw new AdminActionError("INVALID_STATE", RESET_MESSAGES.CHANGED, { reason: "changed" });
    const link = await replaceLink(db, session, id, "admin", now);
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
  const row = await links(db).findOne({ identifier: `${RESET_IDENTIFIER_PREFIX}${token}` }, { projection: { value: 1, expiresAt: 1 } });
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
    const row = await links(db).findOneAndDelete({ identifier: `${RESET_IDENTIFIER_PREFIX}${input.token}` }, { session });
    if (!row || !(row.expiresAt instanceof Date) || row.expiresAt.getTime() <= now.getTime() || !/^[0-9a-f]{24}$/.test(row.value)) return { ok: false };
    const userId = new ObjectId(row.value);
    const user = await users(db).findOne({ _id: userId }, { session, projection: { status: 1 } });
    if (!user || !canResetPassword(user.status)) return { ok: false };

    const credential = await db.collection("account").updateOne({ userId, providerId: "credential" }, { $set: { password: input.passwordHash, updatedAt: now } }, { session });
    if (credential.matchedCount === 0) {
      // Every V1 account has one (sign-up makes it); written the way Better Auth would, just in case.
      await db.collection("account").insertOne({ accountId: userId.toHexString(), providerId: "credential", userId, password: input.passwordHash, createdAt: now, updatedAt: now }, { session });
    }
    await db.collection("session").deleteMany({ userId }, { session });
    await db.collection(USER_COLLECTION).updateOne({ _id: userId }, { $set: { failedLoginCount: 0, lockedUntil: null, updatedAt: now } }, { session });
    await links(db).deleteMany({ value: row.value, identifier: prefixFilter }, { session });
    const via: ResetVia = row.via === "email" ? "email" : "admin";
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne({ schemaVersion: 1, actorId: userId, action: "user.password_reset", subject: { type: "user", id: userId }, data: { via }, at: now }, { session });
    return { ok: true, userId, via };
  });
}
