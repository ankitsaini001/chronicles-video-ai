import { randomInt } from "node:crypto";
import { type ClientSession, type Db, ObjectId } from "mongodb";
import { z } from "zod";
import { ALLOWLIST_COLLECTION } from "./allowlist";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { finishIdempotencyInTransaction, IDEMPOTENCY_COLLECTION, type IdempotencyLock } from "./idempotency";
import { INSTAGRAM_CONNECTIONS_COLLECTION } from "./instagram-connections";
import { JOBS_COLLECTION } from "./jobs";
import { isLanguageEnabled, LANGUAGES, languageUnavailableMessage, type Language } from "./languages";
import { USER_COLLECTION } from "./login-guard";
import { NOTIFICATIONS_COLLECTION } from "./notifications";
import { cancelWaitingPublishJobs, hasPostInFlight, OPEN_POST_STATES, POSTS_COLLECTION, PUBLISH_ATTEMPTS_COLLECTION, type PostDocument } from "./post-approval";
import { POST_OPEN_PROJECT_STATES, PROJECTS_COLLECTION, ProjectActionError, VOICE_GENDERS, type ProjectDocument, type VoiceGender } from "./projects";
import { PROVIDER_USAGE_COLLECTION } from "./provider-usage";
import { hashRateLimitSubject, RATE_LIMITS_COLLECTION } from "./rate-limit";
import { CAPTION_OVERRIDES_COLLECTION } from "./caption-fixes";
import { PLAN_VERSIONS_COLLECTION, STORYBOARD_APPROVALS_COLLECTION } from "./collections";
import { RENDERS_COLLECTION } from "./renders";
import { toUserRole } from "./roles";
import { REVISIONS_COLLECTION } from "./revisions";
import { SPEECH_ARTIFACTS_COLLECTION } from "./speech-artifacts";
import { USAGE_COUNTERS_COLLECTION } from "./usage-counters";

// F33 Settings: the account itself (API.md B2, B3; DATABASE.md §6.7, §7.2 row 17, §4.25, §4.26).
//
// - B2 `updateUserDefaults`: name, default language (only an ENABLED one) and default voice. The time
//   zone is not changeable (founder 2026-11-29: the app shows every time in India time).
// - B3 `requestAccountDeletion`: ONE transaction. Refused while a post is being published (the running
//   job could otherwise post after the account is gone). User → `deleting` (not `active`: login, every
//   session read and the publish job's approval re-check `user_not_active` all stop), every session
//   deleted, `scheduled` / `publish_failed` posts → `cancelled` with their waiting publish jobs, the
//   project back to `video_ready`, running jobs asked to stop, a `deletionRequests` record with
//   `eraseAfter` = now + 30 days, audit. Right after: `deleteInstagramForDeletion` (Meta's rule).
// - 30-day grace: `restoreAccount` (ops CLI) undoes it; `eraseAccountNow` (ops CLI, founder's own test)
//   moves `eraseAfter` to now.
// - Day 30: the daily Inngest job runs `eraseAccount` for each due request (DATABASE.md §6.7 step 4):
//   one anonymous `deletionLog` entry FIRST (written once, its id kept on the request), then the R2
//   folder (a callback: this package doesn't talk to R2), every owner-scoped collection, the allowlist
//   entry, the rate-limit counters, providerUsage and auditLogs anonymized, finally the Better Auth rows
//   and the request record. Safe to repeat: it deletes whatever is left.

export const DELETION_REQUESTS_COLLECTION = "deletionRequests";
export const DELETION_LOG_COLLECTION = "deletionLog";
/** Better Auth's collections (DATABASE.md §4.2–4.4). */
const SESSION_COLLECTION = "session";
const ACCOUNT_COLLECTION = "account";
const VERIFICATION_COLLECTION = "verification";

/** The grace period before the erase (founder decision 2026-11-13). */
export const ACCOUNT_DELETION_GRACE_DAYS = 30;
/** Erases per daily run: with the token renewals (at most 900) the run stays under Inngest's 1,000 steps. */
export const ACCOUNT_ERASE_BATCH = 50;

export const ACCOUNT_MESSAGES = {
  POST_IN_FLIGHT: "A post is being published to Instagram right now. Please try again in a few minutes.",
  WRONG_PASSWORD: "Your password is incorrect.",
  CONFIRM: 'Type DELETE to confirm.',
  NOT_ACTIVE: "This account is already closed.",
  /** F34 review (round 2): the last active admin can't close their account in the app. */
  LAST_ADMIN: "You're the only admin. Make someone else an admin first.",
} as const;

/** Every collection whose documents carry the user's `ownerId` and are deleted at the erase (§6.7). */
export const OWNER_SCOPED_COLLECTIONS = [
  PROJECTS_COLLECTION,
  PLAN_VERSIONS_COLLECTION,
  REVISIONS_COLLECTION,
  STORYBOARD_APPROVALS_COLLECTION,
  JOBS_COLLECTION,
  SPEECH_ARTIFACTS_COLLECTION,
  RENDERS_COLLECTION,
  CAPTION_OVERRIDES_COLLECTION,
  POSTS_COLLECTION,
  PUBLISH_ATTEMPTS_COLLECTION,
  NOTIFICATIONS_COLLECTION,
  IDEMPOTENCY_COLLECTION,
  USAGE_COUNTERS_COLLECTION,
  INSTAGRAM_CONNECTIONS_COLLECTION,
] as const;

export type UserStatus = "active" | "suspended" | "deleting";

/** The `user` fields this module reads (Better Auth's document plus ours). */
export interface AccountUserDocument {
  _id: ObjectId;
  name: string;
  email: string;
  status: UserStatus;
  role?: string;
  timezone?: string;
  defaultLanguage?: Language;
  defaultVoiceGender?: VoiceGender;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface DeletionRequestDocument {
  _id: ObjectId;
  kind: "account" | "meta_data";
  status: "pending" | "completed" | "failed" | "cancelled";
  /** `account` requests: whose account (removed together with the record at the erase). */
  ownerId?: ObjectId;
  eraseAfter?: Date;
  requestedAt: Date;
  completedAt?: Date | null;
  cancelledAt?: Date | null;
  /** The `deletionLog` id, set once just before the entry is written (so it is written once). */
  logId?: string;
  confirmationCode?: string;
  igUserId?: string;
  error?: { code: string; message: string };
}

export interface DeletionLogDocument {
  _id: string;
  signedUpMonth: string;
  deletionRequestedMonth: string;
  erasedMonth: string;
  reason: "user_request";
  projectsCount: number;
  videosCount: number;
  postsPublishedCount: number;
  languagesUsed: Language[];
  aiCostRange: string;
  schemaVersion: 1;
}

const users = (db: Db) => db.collection<AccountUserDocument>(USER_COLLECTION);
const requests = (db: Db) => db.collection<DeletionRequestDocument>(DELETION_REQUESTS_COLLECTION);

function oid(id: string | ObjectId): ObjectId {
  if (id instanceof ObjectId) return id;
  if (!/^[0-9a-f]{24}$/.test(id)) throw new ProjectActionError("NOT_FOUND", "Not found.");
  return new ObjectId(id);
}

// ---------- B2 ----------

const NAME_MAX = 80;

/** B2 body (API.md B2 as built in F33): at least one of name, defaultLanguage, defaultVoiceGender. No timezone. */
export const UpdateMeBodySchema = z
  .strictObject({
    name: z
      .string({ error: "must be text" })
      .transform((v) => v.normalize("NFC").trim())
      .pipe(z.string().min(1, { error: "enter your name" }).max(NAME_MAX, { error: `must be at most ${NAME_MAX} characters` }))
      .optional(),
    defaultLanguage: z.enum(LANGUAGES, { error: `must be one of ${LANGUAGES.join(", ")}` }).optional(),
    defaultVoiceGender: z.enum(VOICE_GENDERS, { error: `must be one of ${VOICE_GENDERS.join(", ")}` }).optional(),
  })
  .refine((b) => b.name !== undefined || b.defaultLanguage !== undefined || b.defaultVoiceGender !== undefined, { error: "send at least one field", path: [] });

export type UpdateMeBody = z.infer<typeof UpdateMeBodySchema>;

/**
 * B2: save the user's name and defaults (only while `active`). A language that is switched off
 * (languages.ts) → LANGUAGE_UNAVAILABLE (422), nothing saved. Returns the saved values.
 */
export async function updateUserDefaults(db: Db, userId: string, body: UpdateMeBody, now: Date = new Date()): Promise<{ name: string; defaultLanguage: Language | undefined; defaultVoiceGender: VoiceGender | undefined }> {
  if (body.defaultLanguage !== undefined && !isLanguageEnabled(body.defaultLanguage)) {
    throw new ProjectActionError("LANGUAGE_UNAVAILABLE", languageUnavailableMessage(), { language: body.defaultLanguage });
  }
  const set: Record<string, unknown> = { updatedAt: now };
  if (body.name !== undefined) set.name = body.name;
  if (body.defaultLanguage !== undefined) set.defaultLanguage = body.defaultLanguage;
  if (body.defaultVoiceGender !== undefined) set.defaultVoiceGender = body.defaultVoiceGender;
  const saved = await users(db).findOneAndUpdate({ _id: oid(userId), status: "active" }, { $set: set }, { returnDocument: "after", projection: { name: 1, defaultLanguage: 1, defaultVoiceGender: 1 } });
  if (!saved) throw new ProjectActionError("NOT_FOUND", "Please log in again.");
  return { name: saved.name, defaultLanguage: saved.defaultLanguage, defaultVoiceGender: saved.defaultVoiceGender };
}

// ---------- B3 ----------

/**
 * B3 refused (409 INVALID_STATE): a post is being published, the account is not active any more, or it is
 * the last active admin (F34 round 2: "You're the only admin. Make someone else an admin first.").
 */
export class AccountDeletionError extends Error {
  override name = "AccountDeletionError";
  constructor(readonly code: "POST_IN_FLIGHT" | "NOT_ACTIVE" | "LAST_ADMIN") {
    super(ACCOUNT_MESSAGES[code]);
  }
}

/**
 * True when this user is an `admin` and no OTHER active admin exists (F34 round 2). Read inside B3's
 * transaction. Two admins closing their accounts at the very same moment could both pass (two reads, no
 * shared write): an accepted risk, the way back is `restore-account` (30 days) or `make-admin`.
 */
export async function isLastActiveAdmin(db: Db, user: { _id: ObjectId; role?: unknown }, session?: ClientSession): Promise<boolean> {
  if (toUserRole(user.role) !== "admin") return false;
  const others = await users(db).countDocuments({ _id: { $ne: user._id }, role: "admin", status: "active" }, { limit: 1, ...(session ? { session } : {}) });
  return others === 0;
}

/** B3's 202 answer (API.md B3). */
export type DeletionRequestResource = { deletionRequestId: string; status: "pending"; requestedAt: string; eraseAfter: string };

export type AccountDeletionResult = {
  request: DeletionRequestDocument;
  answer: DeletionRequestResource;
  /** Publish jobs that waited for a scheduled time and were cancelled: send `job.cancelled` for each after the commit. */
  cancelledJobIds: ObjectId[];
};

export function eraseAfterOf(requestedAt: Date): Date {
  return new Date(requestedAt.getTime() + ACCOUNT_DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * B3 (DATABASE.md §6.7 step 1, §7.2 row 17), ONE transaction. The password and the "DELETE"
 * confirmation are checked by the caller BEFORE this. `idempotencyLock`: the answer is saved inside
 * the same transaction, so the same click can never do it twice.
 */
export async function requestAccountDeletion(
  db: Db,
  input: {
    ownerId: string;
    now?: Date;
    idempotencyLock?: IdempotencyLock | null;
    /** Code review ops gap: the team's command for a user who emailed in. */
    via?: "ops_cli";
    /** The ops command only (it prints a warning first): close the last active admin's account anyway. */
    allowLastAdmin?: boolean;
  },
): Promise<AccountDeletionResult> {
  const now = input.now ?? new Date();
  const ownerId = oid(input.ownerId);
  const session = db.client.startSession();
  let result: AccountDeletionResult | null = null;
  try {
    await session.withTransaction(async () => {
      result = null;
      const user = await users(db).findOne({ _id: ownerId }, { session, projection: { status: 1, role: 1 } });
      if (!user || user.status !== "active") throw new AccountDeletionError("NOT_ACTIVE");
      // F34 round 2: the app never closes the last active admin's account (nobody could change roles any more).
      if (!input.allowLastAdmin && (await isLastActiveAdmin(db, user, session))) throw new AccountDeletionError("LAST_ADMIN");
      // F30 review MUST: never while a post is being published (the running job could post afterwards).
      if (await hasPostInFlight(db, { ownerId }, session)) throw new AccountDeletionError("POST_IN_FLIGHT");

      const moved = await users(db).updateOne({ _id: ownerId, status: "active" }, { $set: { status: "deleting", updatedAt: now } }, { session });
      if (moved.modifiedCount !== 1) throw new AccountDeletionError("NOT_ACTIVE");
      await db.collection(SESSION_COLLECTION).deleteMany({ userId: ownerId }, { session });
      // F35: an open password-reset link stops working too (A6 also refuses a deleting account).
      await db.collection(VERIFICATION_COLLECTION).deleteMany({ value: ownerId.toHexString(), identifier: { $regex: "^reset-password:" } }, { session });

      const cancelledJobIds = await cancelAllOpenPosts(db, session, ownerId, now);
      await db
        .collection(JOBS_COLLECTION)
        .updateMany({ ownerId, state: { $in: ["queued", "running"] }, cancelRequestedAt: null }, { $set: { cancelRequestedAt: now, updatedAt: now } }, { session });

      const request: DeletionRequestDocument = { _id: new ObjectId(), kind: "account", status: "pending", ownerId, requestedAt: now, eraseAfter: eraseAfterOf(now) };
      await requests(db).insertOne(request, { session });
      await db
        .collection(AUDIT_LOGS_COLLECTION)
        .insertOne(
          {
            schemaVersion: 1,
            actorId: input.via ? null : ownerId,
            action: "account.deletion_requested",
            subject: { type: "deletionRequest", id: request._id },
            data: { eraseAfter: request.eraseAfter, ownerId, ...(input.via ? { via: input.via } : {}) },
            at: now,
          },
          { session },
        );
      const answer: DeletionRequestResource = { deletionRequestId: request._id.toHexString(), status: "pending", requestedAt: now.toISOString(), eraseAfter: request.eraseAfter!.toISOString() };
      if (input.idempotencyLock) await finishIdempotencyInTransaction(db, input.idempotencyLock, 202, answer, session);
      result = { request, answer, cancelledJobIds };
    });
  } finally {
    await session.endSession();
  }
  return result!;
}

/**
 * Inside B3's transaction: every `scheduled` / `publish_failed` post of the owner → `cancelled`, the
 * waiting publish jobs of the scheduled ones → `cancelled`, and each project still on its publish step
 * (`scheduled` / `publish_failed`, no job running) back to `video_ready` (like H5), so a restored
 * account finds its videos ready to approve again. Returns the cancelled waiting job ids.
 */
async function cancelAllOpenPosts(db: Db, session: ClientSession, ownerId: ObjectId, now: Date): Promise<ObjectId[]> {
  const open = await db
    .collection<PostDocument>(POSTS_COLLECTION)
    .find({ ownerId, state: { $in: [...OPEN_POST_STATES] } }, { session, projection: { _id: 1, state: 1, jobId: 1, projectId: 1 } })
    .toArray();
  if (open.length === 0) return [];
  const waiting = open.filter((p) => p.state === "scheduled" && p.jobId).map((p) => p.jobId!);
  await cancelWaitingPublishJobs(db, session, { ownerId, jobIds: waiting, now });
  await db.collection<PostDocument>(POSTS_COLLECTION).updateMany({ ownerId, state: { $in: [...OPEN_POST_STATES] } }, { $set: { state: "cancelled", nextAttemptAt: null, updatedAt: now } }, { session });
  await db
    .collection<ProjectDocument>(PROJECTS_COLLECTION)
    .updateMany(
      { ownerId, _id: { $in: open.map((p) => p.projectId) }, state: { $in: [...POST_OPEN_PROJECT_STATES] }, activeJobId: null, currentRenderId: { $ne: null } },
      { $set: { state: "video_ready", lastError: null, updatedAt: now }, $inc: { stateVersion: 1 } },
      { session },
    );
  return waiting;
}

/**
 * Right after B3's commit (and again in every daily run while the request is pending): the Instagram
 * connection document, with its encrypted token, is deleted (Meta's rule: Meta data goes as soon as the
 * user leaves). Only for a user who is `deleting`. Returns true when a connection was deleted.
 */
export async function deleteInstagramForDeletion(db: Db, ownerId: string | ObjectId, now: Date = new Date()): Promise<boolean> {
  const owner = oid(ownerId);
  const user = await users(db).findOne({ _id: owner }, { projection: { status: 1 } });
  if (user && user.status !== "deleting") return false;
  const result = await db.collection(INSTAGRAM_CONNECTIONS_COLLECTION).deleteOne({ ownerId: owner });
  if (result.deletedCount === 1) {
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne({ schemaVersion: 1, actorId: owner, action: "instagram.deleted_for_account_deletion", subject: { type: "user", id: owner }, data: {}, at: now });
  }
  return result.deletedCount === 1;
}

// ---------- Ops CLI: restore / erase now ----------

export type OpsAccountPlan =
  | { ok: true; user: Pick<AccountUserDocument, "_id" | "email" | "status">; request: DeletionRequestDocument }
  | { ok: false; reason: string };

/** The user (by lowercased email) and their PENDING account-deletion request, or why there is nothing to do. */
export async function findPendingAccountDeletion(db: Db, email: string): Promise<OpsAccountPlan> {
  const user = await users(db).findOne({ email }, { projection: { email: 1, status: 1 } });
  if (!user) return { ok: false, reason: `No account with the email ${email}.` };
  const request = await requests(db).findOne({ kind: "account", status: "pending", ownerId: user._id }, { sort: { requestedAt: -1 } });
  if (!request) return { ok: false, reason: `${email} has no pending account deletion (status ${user.status}).` };
  if (user.status !== "deleting") return { ok: false, reason: `${email} has a pending deletion request but the account is ${user.status}, not deleting. Look at it by hand.` };
  return { ok: true, user, request };
}

/**
 * Restore (DATABASE.md §6.7 step 3): the ops CLI (`via: ops_cli`, the default) and the admin page (F34 I6,
 * `via: admin` with the admin as `actorId`). Only while the request is pending and BEFORE `eraseAfter`.
 * One transaction: user → `active`, request → `cancelled`, audit `account.restored`. Cancelled posts stay
 * cancelled; Instagram must be connected again. False when it changed meanwhile. `clearLoginLock` (F34
 * review N2, the admin page): the login lock is cleared too, like a reactivate. Throws
 * `AccountStateChangedError` when the request was cancelled but the user is not `deleting` any more.
 */
export async function restoreAccount(
  db: Db,
  input: { requestId: ObjectId; ownerId: ObjectId; now?: Date; via?: "ops_cli" | "admin"; actorId?: ObjectId | null; clearLoginLock?: boolean },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const session = db.client.startSession();
  let done = false;
  try {
    await session.withTransaction(async () => {
      done = false;
      const request = await requests(db).findOneAndUpdate(
        { _id: input.requestId, ownerId: input.ownerId, kind: "account", status: "pending", eraseAfter: { $gt: now } },
        { $set: { status: "cancelled", cancelledAt: now } },
        { session },
      );
      if (!request) return;
      const unlock = input.clearLoginLock ? { lockedUntil: null, failedLoginCount: 0 } : {};
      const user = await users(db).updateOne({ _id: input.ownerId, status: "deleting" }, { $set: { status: "active", ...unlock, updatedAt: now } }, { session });
      if (user.modifiedCount !== 1) throw new AccountStateChangedError();
      await db
        .collection(AUDIT_LOGS_COLLECTION)
        .insertOne(
          { schemaVersion: 1, actorId: input.actorId ?? null, action: "account.restored", subject: { type: "user", id: input.ownerId }, data: { deletionRequestId: input.requestId, via: input.via ?? "ops_cli" }, at: now },
          { session },
        );
      done = true;
    });
  } finally {
    await session.endSession();
  }
  return done;
}

/** The restore found the user no longer `deleting` (changed meanwhile); the transaction rolls back. */
export class AccountStateChangedError extends Error {
  override name = "AccountStateChangedError";
  constructor() {
    super("The account is not in the deleting state any more; nothing was changed.");
  }
}

/** Founder's own test (ops CLI): a PENDING request's `eraseAfter` → now, so the next daily run erases it. False when it changed meanwhile. */
export async function eraseAccountNow(db: Db, input: { requestId: ObjectId; ownerId: ObjectId; now?: Date }): Promise<boolean> {
  const now = input.now ?? new Date();
  const moved = await requests(db).updateOne({ _id: input.requestId, ownerId: input.ownerId, kind: "account", status: "pending" }, { $set: { eraseAfter: now } });
  if (moved.modifiedCount === 1) {
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne({ schemaVersion: 1, actorId: null, action: "account.erase_now", subject: { type: "user", id: input.ownerId }, data: { deletionRequestId: input.requestId, via: "ops_cli" }, at: now });
  }
  return moved.modifiedCount === 1;
}

// ---------- Day 30: the erase ----------

/** Pending account requests whose 30 days are over (oldest first), at most ACCOUNT_ERASE_BATCH. */
export async function findAccountsDueForErase(db: Db, now: Date = new Date(), limit: number = ACCOUNT_ERASE_BATCH): Promise<{ id: string }[]> {
  const due = await requests(db).find({ kind: "account", status: "pending", eraseAfter: { $lte: now } }, { projection: { _id: 1 }, sort: { eraseAfter: 1 }, limit }).toArray();
  return due.map((r) => ({ id: r._id.toHexString() }));
}

/**
 * Owners with a pending account deletion who STILL have an Instagram connection (the daily run deletes
 * it; code review NICE 5), oldest request first, at most `limit`.
 */
export async function ownersPendingDeletion(db: Db, limit: number = ACCOUNT_ERASE_BATCH): Promise<string[]> {
  const pending = await requests(db).find({ kind: "account", status: "pending", ownerId: { $exists: true } }, { projection: { ownerId: 1 }, sort: { requestedAt: 1, _id: 1 } }).toArray();
  if (pending.length === 0) return [];
  const owners = pending.map((r) => r.ownerId!);
  const withConnection = new Set((await db.collection(INSTAGRAM_CONNECTIONS_COLLECTION).find({ ownerId: { $in: owners } }, { projection: { ownerId: 1 } }).toArray()).map((c) => (c.ownerId as ObjectId).toHexString()));
  return [...new Set(owners.map((o) => o.toHexString()))].filter((o) => withConnection.has(o)).slice(0, limit);
}

/**
 * Code review SHOULD 1: an erase that failed (R2 down, a database error) is recorded on its request
 * (`error`, plain code + short message, no personal data) with an audit `account.erase_failed`; the daily
 * run goes on with the next account and tries this one again the next day.
 */
export async function recordEraseFailure(db: Db, requestId: string, error: unknown, now: Date = new Date()): Promise<void> {
  const id = oid(requestId);
  const code = error instanceof Error ? error.name : "Error";
  const failure = { code, message: "The erase did not finish; it is tried again at the next daily run." };
  await requests(db).updateOne({ _id: id, status: "pending" }, { $set: { error: failure } });
  await db.collection(AUDIT_LOGS_COLLECTION).insertOne({ schemaVersion: 1, actorId: null, action: "account.erase_failed", subject: { type: "deletionRequest", id }, data: { code }, at: now });
}

export type EraseOutcome = "erased" | "not_due" | "not_deleting" | "failed";

/** Month in India time, `YYYY-MM` (deletionLog keeps months only, §4.26). */
export function monthOf(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" }).formatToParts(date);
  return `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}`;
}

/** Total AI cost as a range, never exact (§4.26). */
export function aiCostRangeOf(totalInr: number): string {
  if (totalInr < 100) return "₹0-100";
  if (totalInr < 200) return "₹100-200";
  if (totalInr < 500) return "₹200-500";
  return "₹500+";
}

const LOG_ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/** `acct_` + 8 random characters: a code with no link to the person (not an ObjectId: no timestamp). */
export function newDeletionLogId(): string {
  let id = "acct_";
  for (let i = 0; i < 8; i++) id += LOG_ID_ALPHABET[randomInt(LOG_ID_ALPHABET.length)];
  return id;
}

/** The anonymous facts about an account, read BEFORE anything is deleted. */
async function deletionFacts(db: Db, owner: ObjectId, user: AccountUserDocument | null, request: DeletionRequestDocument, now: Date): Promise<Omit<DeletionLogDocument, "_id">> {
  const [projectsCount, videosCount, postsPublishedCount, renderProjectIds, cost] = await Promise.all([
    db.collection(PROJECTS_COLLECTION).countDocuments({ ownerId: owner }),
    db.collection(RENDERS_COLLECTION).countDocuments({ ownerId: owner }),
    db.collection(POSTS_COLLECTION).countDocuments({ ownerId: owner, state: "published" }),
    db.collection(RENDERS_COLLECTION).distinct("projectId", { ownerId: owner }),
    db.collection(PROVIDER_USAGE_COLLECTION).aggregate<{ total: number }>([{ $match: { ownerId: owner } }, { $group: { _id: null, total: { $sum: "$estCostInr" } } }]).toArray(),
  ]);
  const languages = renderProjectIds.length ? await db.collection(PROJECTS_COLLECTION).distinct("language", { ownerId: owner, _id: { $in: renderProjectIds } }) : [];
  return {
    signedUpMonth: monthOf(user?.createdAt instanceof Date ? user.createdAt : request.requestedAt),
    deletionRequestedMonth: monthOf(request.requestedAt),
    erasedMonth: monthOf(now),
    reason: "user_request",
    projectsCount,
    videosCount,
    postsPublishedCount,
    languagesUsed: LANGUAGES.filter((l) => languages.includes(l)),
    aiCostRange: aiCostRangeOf(cost[0]?.total ?? 0),
    schemaVersion: 1,
  };
}

/**
 * DATABASE.md §6.7 step 4 for ONE due request. Idempotent: a repeat (after a crash or a retry)
 * deletes whatever is left, and the deletionLog entry is written once (its id is saved on the
 * request first; a second insert with the same id is ignored). `deleteFiles` deletes the R2 folder
 * `users/<ownerId>/` (the caller's guarded R2 delete) and runs BEFORE any MongoDB record goes, so a
 * failed R2 delete leaves everything in place to try again the next day.
 */
export async function eraseAccount(db: Db, requestId: string, deps: { deleteFiles: (ownerId: string) => Promise<number>; now?: Date }): Promise<{ outcome: EraseOutcome; filesDeleted: number }> {
  const now = deps.now ?? new Date();
  const request = await requests(db).findOne({ _id: oid(requestId), kind: "account", status: "pending", eraseAfter: { $lte: now } });
  if (!request || !request.ownerId) return { outcome: "not_due", filesDeleted: 0 };
  const owner = request.ownerId;
  const user = await users(db).findOne({ _id: owner });
  // Safety: only an account that is still being deleted (a restore moves it back to active).
  if (user && user.status !== "deleting") return { outcome: "not_deleting", filesDeleted: 0 };

  // 1. The anonymous deletionLog entry, once.
  let logId = request.logId;
  if (!logId) {
    const facts = await deletionFacts(db, owner, user, request, now);
    const claimed = await requests(db).findOneAndUpdate({ _id: request._id, logId: { $exists: false } }, { $set: { logId: newDeletionLogId() } }, { returnDocument: "after" });
    logId = claimed?.logId ?? (await requests(db).findOne({ _id: request._id }, { projection: { logId: 1 } }))?.logId;
    if (!logId) throw new Error("The deletion log id could not be saved.");
    try {
      await db.collection<DeletionLogDocument>(DELETION_LOG_COLLECTION).insertOne({ _id: logId, ...facts });
    } catch (error) {
      if ((error as { code?: unknown }).code !== 11000) throw error;
    }
  } else if (!(await db.collection<DeletionLogDocument>(DELETION_LOG_COLLECTION).findOne({ _id: logId }, { projection: { _id: 1 } }))) {
    // The id was saved but the entry never written (a crash in between): nothing was deleted yet.
    await db.collection<DeletionLogDocument>(DELETION_LOG_COLLECTION).insertOne({ _id: logId, ...(await deletionFacts(db, owner, user, request, now)) });
  }

  // 2. The files (R2 folder users/<ownerId>/).
  const filesDeleted = await deps.deleteFiles(owner.toHexString());

  // 3. Every owner-scoped collection.
  for (const name of OWNER_SCOPED_COLLECTIONS) await db.collection(name).deleteMany({ ownerId: owner });

  // 4. The invite (their email), so coming back needs a new invite.
  await db.collection(ALLOWLIST_COLLECTION).deleteMany(user ? { $or: [{ email: user.email }, { signedUpUserId: owner }] } : { signedUpUserId: owner });

  // 5. Rate-limit counters for the user's id and email (they hold only a hash; recomputed here).
  const hashes = [hashRateLimitSubject(owner.toHexString()), ...(user ? [hashRateLimitSubject(user.email)] : [])];
  await db.collection(RATE_LIMITS_COLLECTION).deleteMany({ _id: { $regex: `^[a-z0-9-]+:sha256:(${hashes.join("|")}):` } } as never);

  // 6. Anonymized, not deleted: spend rows keep provider, units, cost and date; audit entries keep the action and time.
  await db.collection(PROVIDER_USAGE_COLLECTION).updateMany({ ownerId: owner }, { $unset: { ownerId: "", projectId: "", jobId: "" }, $set: { anonymized: true } });
  await db.collection(AUDIT_LOGS_COLLECTION).updateMany({ $or: [{ actorId: owner }, { "subject.id": owner }, { "data.ownerId": owner }] }, { $set: { actorId: null, anonymized: true }, $unset: { data: "", "subject.id": "" } });

  // 7. Finally the Better Auth rows and the request record itself.
  await db.collection(VERIFICATION_COLLECTION).deleteMany({ value: owner.toHexString() });
  await db.collection(SESSION_COLLECTION).deleteMany({ userId: owner });
  await db.collection(ACCOUNT_COLLECTION).deleteMany({ userId: owner });
  await users(db).deleteOne({ _id: owner, status: "deleting" });
  // This request, and any earlier one that was cancelled by a restore (it still names the person).
  await requests(db).deleteMany({ kind: "account", ownerId: owner });
  return { outcome: "erased", filesDeleted };
}
