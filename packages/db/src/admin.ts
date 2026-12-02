import { type ClientSession, type Db, type Document, ObjectId } from "mongodb";
import { AccountStateChangedError, DELETION_REQUESTS_COLLECTION, restoreAccount, type DeletionRequestDocument, type UserStatus } from "./account";
import { ADMIN_PAGE, AdminActionError, afterCursor, DAY_MS, decodeAdminCursor, encodeAdminCursor, escapeRegex, toObjectId } from "./admin-common";
import { monthCostsOf } from "./admin-costs";
import { ALLOWLIST_COLLECTION, normalizeEmail, type AllowlistEntry } from "./allowlist";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { INSTAGRAM_CONNECTIONS_COLLECTION, type InstagramConnectionDocument } from "./instagram-connections";
import { JOBS_COLLECTION, type JobDocument, type JobState, type JobType } from "./jobs";
import { USER_COLLECTION } from "./login-guard";
import { openResetLinkOf } from "./password-reset";
import { hasPostInFlight, invalidateOpenPosts, POSTS_COLLECTION, type PostDocument } from "./post-approval";
import { PROJECTS_COLLECTION } from "./projects";
import { isStaffRole, STAFF_ROLES, toUserRole, type UserRole } from "./roles";
import { readUsageCount } from "./usage-counters";
import { DEFAULT_TIMEZONE, isValidTimezone, USAGE_LIMITS, usagePeriods } from "./usage";

// F34 Admin (API.md §14.9 I1–I6, I16; DATABASE.md §4.1, §4.5, §7.2 row 16). Only staff (manager or admin,
// roles.ts) reach these functions; I16 (change a role) only admins. The API checks the role first. Every
// CHANGE is one transaction with its audit entry (founder decision 3: changes are audited, page views are not):
//   - I2 add / I3 remove an invite: `allowlist.added` / `allowlist.removed` (no email in the audit entry:
//     an audit entry outlives the invite, and the erase only anonymizes entries that point to a user).
//   - I6 suspend: user `suspended`, every session deleted, `queued`/`running` jobs asked to stop,
//     `scheduled`/`publish_failed` posts → `approval_invalidated` (their waiting publish jobs cancelled),
//     audit `user.suspended` with the reason. Refused while a post is being published (like B3), and for
//     your own account. The status write conflicts with H2's write on the same user (`lastPostApprovedAt`),
//     so a post approved at the same moment either commits first (and is then invalidated here) or is
//     refused (`not_active`).
//   - I6 reactivate: `active` again, the login lock cleared; audit `user.reactivated`.
//   - I6 restore: a `deleting` account before `eraseAfter` = the F33 restore (`restoreAccount`, `via: admin`),
//     the login lock cleared too.
//   - I6 only touches CREATOR accounts (founder 2026-12-02): an admin or manager account is refused
//     (`staff`, "Change their role to Creator first."), whatever the change. A staff account can only be
//     suspended or deleting if it got there outside I6 (the database by hand, or its own B3 delete); an
//     admin then makes it a creator first (I16 allows that in any status) and restores / reactivates it.
//   - I16 role: creator | manager | admin, admins only, never your own; promoting needs an `active` account;
//     a conditional write (role as read, + `status: active` when promoting) + audit `user.role_changed`
//     `{ from, to }`. The same role → unchanged, no audit. Takes effect on the user's next request (the
//     role is read from the database on every request; no logout).
//   - make-admin (ops CLI only): role `admin`, audit `user.made_admin` `via: ops_cli`.
// Admins see metadata only: never plan text, captions, videos or tokens.

export const ADMIN_MESSAGES = {
  FORBIDDEN: "You don't have access to this page.",
  INVITE_EXISTS: "This email is already on the invite list.",
  INVITE_NOT_FOUND: "This invite was not found. Reload the list.",
  USER_NOT_FOUND: "User not found.",
  SELF: "You can't suspend your own account.",
  SELF_CHANGE: "You can't change your own account here.",
  SELF_ROLE: "You can't change your own role.",
  STAFF: "This is an admin or manager account. Change their role to Creator first.",
  ROLE_NOT_ACTIVE: "Only an active account can be made a manager or admin.",
  POST_IN_FLIGHT: "A post is being published to Instagram right now. Please try again in a few minutes.",
  DELETING: "This account is being deleted. Restore it instead.",
  ERASE_DUE: "The 30 days are over: this account is being erased and can't be restored.",
  CHANGED: "This account changed meanwhile. Reload and try again.",
} as const;

const NOTE_MAX = 200;
export const SUSPEND_REASON_MAX = 200;

const users = (db: Db) => db.collection<AdminUserDocument>(USER_COLLECTION);
const allowlist = (db: Db) => db.collection<AllowlistEntry>(ALLOWLIST_COLLECTION);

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

function audit(actorId: ObjectId | null, action: string, subject: { type: string; id: ObjectId }, data: Record<string, unknown>, at: Date) {
  return { schemaVersion: 1, actorId, action, subject, data, at };
}

// ---------- I1–I3 invite list ----------

export type AllowlistEntryResource = { id: string; email: string; note: string | null; invitedBy: string | null; createdAt: string; signedUpUserId: string | null };

export function toAllowlistEntryResource(doc: AllowlistEntry): AllowlistEntryResource {
  return {
    id: doc._id.toHexString(),
    email: doc.email,
    note: doc.note ?? null,
    invitedBy: doc.invitedBy ? doc.invitedBy.toHexString() : null,
    createdAt: doc.createdAt.toISOString(),
    signedUpUserId: doc.signedUpUserId ? doc.signedUpUserId.toHexString() : null,
  };
}

/** I1: newest first (`createdAt` desc, `_id` desc); `q` = email prefix (case-insensitive: emails are lowercase). */
export async function listAllowlist(db: Db, input: { q?: string | null; limit?: number; cursor?: string | null }): Promise<{ items: AllowlistEntryResource[]; nextCursor: string | null }> {
  const limit = input.limit ?? ADMIN_PAGE.defaultLimit;
  const q = (input.q ?? "").trim().toLowerCase();
  const filter: Document = q ? { email: { $regex: `^${escapeRegex(q)}` } } : {};
  if (input.cursor) Object.assign(filter, afterCursor("createdAt", decodeAdminCursor(input.cursor, "allowlist", q)));
  const docs = await allowlist(db).find(filter, { sort: { createdAt: -1, _id: -1 }, limit: limit + 1 }).toArray();
  const page = docs.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page.map(toAllowlistEntryResource), nextCursor: docs.length > limit && last ? encodeAdminCursor("allowlist", q, last.createdAt, last._id) : null };
}

/** I2: one transaction: the entry + audit `allowlist.added`. A second add of the same email → ALREADY_EXISTS. */
export async function addAllowlistEntry(db: Db, input: { adminId: string; email: string; note?: string | null; now?: Date }): Promise<AllowlistEntryResource> {
  const normalized = normalizeEmail(input.email);
  if (!normalized.ok) throw new AdminActionError("INVALID_INPUT", "Please check the highlighted fields.", { issues: [{ path: "email", message: "must be a valid email address" }] });
  const note = input.note?.normalize("NFC").trim() ?? "";
  if (note.length > NOTE_MAX) throw new AdminActionError("INVALID_INPUT", "Please check the highlighted fields.", { issues: [{ path: "note", message: `must be at most ${NOTE_MAX} characters` }] });
  const now = input.now ?? new Date();
  const adminId = toObjectId(input.adminId, ADMIN_MESSAGES.USER_NOT_FOUND);
  const doc: AllowlistEntry = { _id: new ObjectId(), email: normalized.email, ...(note ? { note } : {}), invitedBy: adminId, createdAt: now, signedUpUserId: null };
  try {
    await inTransaction(db, async (session) => {
      if (await allowlist(db).findOne({ email: doc.email }, { session, projection: { _id: 1 } })) throw new AdminActionError("ALREADY_EXISTS", ADMIN_MESSAGES.INVITE_EXISTS);
      await allowlist(db).insertOne(doc, { session });
      await db.collection(AUDIT_LOGS_COLLECTION).insertOne(audit(adminId, "allowlist.added", { type: "allowlist", id: doc._id }, {}, now), { session });
    });
  } catch (error) {
    // Two adds at the same moment: the unique email index refuses the second.
    if ((error as { code?: unknown }).code === 11000) throw new AdminActionError("ALREADY_EXISTS", ADMIN_MESSAGES.INVITE_EXISTS);
    throw error;
  }
  return toAllowlistEntryResource(doc);
}

/** I3: one transaction: the entry deleted + audit `allowlist.removed`. Stops future sign-ups only. */
export async function removeAllowlistEntry(db: Db, input: { adminId: string; entryId: string; now?: Date }): Promise<{ deleted: true }> {
  const now = input.now ?? new Date();
  const id = toObjectId(input.entryId, ADMIN_MESSAGES.INVITE_NOT_FOUND);
  const adminId = toObjectId(input.adminId, ADMIN_MESSAGES.USER_NOT_FOUND);
  await inTransaction(db, async (session) => {
    const removed = await allowlist(db).findOneAndDelete({ _id: id }, { session });
    if (!removed) throw new AdminActionError("NOT_FOUND", ADMIN_MESSAGES.INVITE_NOT_FOUND);
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne(audit(adminId, "allowlist.removed", { type: "allowlist", id }, { signedUp: removed.signedUpUserId !== null }, now), { session });
  });
  return { deleted: true };
}

// ---------- I4–I6 users ----------

export interface AdminUserDocument {
  _id: ObjectId;
  name: string;
  email: string;
  role?: string;
  status: UserStatus;
  timezone?: string;
  failedLoginCount?: number;
  lockedUntil?: Date | null;
  lastLoginAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Money for one user this IST month: paid now (stored) and on paid plans (price list), plus calls with no price. */
export type MonthCost = { paidNowInr: number; onPaidPlansInr: number; unpricedCalls: number };

export type AdminUserResource = {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  lastLoginAt: string | null;
  lockedUntil: string | null;
  projectCount: number;
  videosThisMonth: number;
  /** Paid now this month (the stored estimates). */
  estCostInrThisMonth: number;
  /** F34 (additive): this month on paid plans, and the calls whose price is unknown. */
  costThisMonth: MonthCost;
  instagramUsername: string | null;
};

type UsageLine = { used: number; limit: number; resetsAt: string };

export type AdminUserDetail = AdminUserResource & {
  failedLoginCount: number;
  usage: { videosToday: UsageLine; projectsToday: UsageLine; voiceCharactersThisMonth: UsageLine };
  /** The last 10 jobs, metadata only (no plan text, no job messages): type, state, the project's title, times. */
  recentJobs: AdminJobSummary[];
  /** `deleting` accounts: the 30-day request (restore allowed while `canRestore`). */
  deletion: { requestedAt: string; eraseAfter: string; daysLeft: number; canRestore: boolean } | null;
  /** `suspended` accounts: the latest suspension's reason and time (from the audit log). */
  suspension: { reason: string; at: string } | null;
  /** F35: an open (unexpired) password-reset link, from the email or an admin: only its expiry, never the link. */
  resetLink: { expiresAt: string } | null;
};

export type AdminJobSummary = {
  id: string;
  projectId: string;
  projectTitle: string | null;
  type: JobType;
  state: JobState;
  attempt: number;
  /** The job's error code when it failed (e.g. PROVIDER_BUSY), never its message. */
  errorCode: string | null;
  createdAt: string;
  finishedAt: string | null;
};

export const ADMIN_USER_STATUSES: readonly UserStatus[] = ["active", "suspended", "deleting"];

const iso = (d: Date | null | undefined) => (d instanceof Date ? d.toISOString() : null);

async function toAdminUsers(db: Db, docs: AdminUserDocument[], now: Date): Promise<AdminUserResource[]> {
  const ids = docs.map((d) => d._id);
  if (ids.length === 0) return [];
  const [projectCounts, costs, connections] = await Promise.all([
    db.collection(PROJECTS_COLLECTION).aggregate<{ _id: ObjectId; n: number }>([{ $match: { ownerId: { $in: ids } } }, { $group: { _id: "$ownerId", n: { $sum: 1 } } }]).toArray(),
    monthCostsOf(db, ids, now),
    db.collection<InstagramConnectionDocument>(INSTAGRAM_CONNECTIONS_COLLECTION).find({ ownerId: { $in: ids }, status: { $ne: "revoked" } }, { projection: { ownerId: 1, username: 1 } }).toArray(),
  ]);
  const projects = new Map(projectCounts.map((p) => [p._id.toHexString(), p.n]));
  const usernames = new Map(connections.map((c) => [c.ownerId.toHexString(), c.username]));
  return docs.map((d) => {
    const id = d._id.toHexString();
    const cost = costs.get(id) ?? { paidNowInr: 0, onPaidPlansInr: 0, unpricedCalls: 0, videos: 0 };
    return {
      id,
      name: d.name,
      email: d.email,
      role: toUserRole(d.role),
      status: d.status,
      createdAt: iso(d.createdAt) ?? new Date(0).toISOString(),
      lastLoginAt: iso(d.lastLoginAt),
      lockedUntil: d.lockedUntil instanceof Date && d.lockedUntil > now ? d.lockedUntil.toISOString() : null,
      projectCount: projects.get(id) ?? 0,
      videosThisMonth: cost.videos,
      estCostInrThisMonth: cost.paidNowInr,
      costThisMonth: { paidNowInr: cost.paidNowInr, onPaidPlansInr: cost.onPaidPlansInr, unpricedCalls: cost.unpricedCalls },
      instagramUsername: usernames.get(id) ?? null,
    };
  });
}

const USER_PROJECTION = { name: 1, email: 1, role: 1, status: 1, timezone: 1, failedLoginCount: 1, lockedUntil: 1, lastLoginAt: 1, createdAt: 1 } as const;

/** I4: newest first (`createdAt` desc, `_id` desc); `q` = name or email prefix (case-insensitive); `status` filter. */
export async function listAdminUsers(
  db: Db,
  input: { q?: string | null; status?: UserStatus | null; limit?: number; cursor?: string | null; now?: Date },
): Promise<{ items: AdminUserResource[]; nextCursor: string | null }> {
  const now = input.now ?? new Date();
  const limit = input.limit ?? ADMIN_PAGE.defaultLimit;
  const q = (input.q ?? "").normalize("NFC").trim();
  const filterKey = `${q.toLowerCase()}|${input.status ?? ""}`;
  const filter: Document = {};
  if (q) filter.$or = [{ email: { $regex: `^${escapeRegex(q.toLowerCase())}` } }, { name: { $regex: `^${escapeRegex(q)}`, $options: "i" } }];
  if (input.status) filter.status = input.status;
  if (input.cursor) {
    const after = afterCursor("createdAt", decodeAdminCursor(input.cursor, "users", filterKey));
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, after];
      delete filter.$or;
    } else Object.assign(filter, after);
  }
  const docs = await users(db).find(filter, { sort: { createdAt: -1, _id: -1 }, limit: limit + 1, projection: USER_PROJECTION }).toArray();
  const page = docs.slice(0, limit);
  const last = page[page.length - 1];
  return { items: await toAdminUsers(db, page, now), nextCursor: docs.length > limit && last ? encodeAdminCursor("users", filterKey, last.createdAt ?? new Date(0), last._id) : null };
}

async function pendingDeletion(db: Db, ownerId: ObjectId, session?: ClientSession): Promise<DeletionRequestDocument | null> {
  return db.collection<DeletionRequestDocument>(DELETION_REQUESTS_COLLECTION).findOne({ kind: "account", status: "pending", ownerId }, { sort: { requestedAt: -1 }, ...(session ? { session } : {}) });
}

/** I5: the list row plus today's usage, the login lock, the last 10 jobs, the deletion or suspension, and (F35) an open reset link's expiry. */
export async function getAdminUser(db: Db, userId: string, now: Date = new Date()): Promise<AdminUserDetail> {
  const id = toObjectId(userId, ADMIN_MESSAGES.USER_NOT_FOUND);
  const doc = await users(db).findOne({ _id: id }, { projection: USER_PROJECTION });
  if (!doc) throw new AdminActionError("NOT_FOUND", ADMIN_MESSAGES.USER_NOT_FOUND);
  const timezone = typeof doc.timezone === "string" && isValidTimezone(doc.timezone) ? doc.timezone : DEFAULT_TIMEZONE;
  const periods = usagePeriods(timezone, now);
  const [[row], videos, projects, voice, jobs, deletion, suspension, resetLink] = await Promise.all([
    toAdminUsers(db, [doc], now),
    readUsageCount(db, userId, "videos", timezone, now),
    readUsageCount(db, userId, "projects", timezone, now),
    readUsageCount(db, userId, "voiceChars", timezone, now),
    db.collection<JobDocument>(JOBS_COLLECTION).find({ ownerId: id }, { sort: { createdAt: -1, _id: -1 }, limit: 10 }).toArray(),
    doc.status === "deleting" ? pendingDeletion(db, id) : Promise.resolve(null),
    doc.status === "suspended"
      ? db.collection<{ data?: { reason?: string }; at: Date }>(AUDIT_LOGS_COLLECTION).findOne({ action: "user.suspended", "subject.id": id }, { sort: { at: -1 }, projection: { data: 1, at: 1 } })
      : Promise.resolve(null),
    openResetLinkOf(db, id, now),
  ]);
  const titles = new Map(
    (await db.collection<{ _id: ObjectId; title: string }>(PROJECTS_COLLECTION).find({ _id: { $in: [...new Set(jobs.map((j) => j.projectId.toHexString()))].map((p) => new ObjectId(p)) }, ownerId: id }, { projection: { title: 1 } }).toArray()).map((p) => [
      p._id.toHexString(),
      p.title,
    ]),
  );
  const eraseAfter = deletion?.eraseAfter ?? null;
  return {
    ...row!,
    failedLoginCount: doc.failedLoginCount ?? 0,
    usage: {
      videosToday: { used: videos, limit: USAGE_LIMITS.videosPerDay, resetsAt: periods.dayResetsAt.toISOString() },
      projectsToday: { used: projects, limit: USAGE_LIMITS.projectsPerDay, resetsAt: periods.dayResetsAt.toISOString() },
      voiceCharactersThisMonth: { used: voice, limit: USAGE_LIMITS.voiceCharactersPerMonth, resetsAt: periods.monthResetsAt.toISOString() },
    },
    recentJobs: jobs.map((j) => ({
      id: j._id.toHexString(),
      projectId: j.projectId.toHexString(),
      projectTitle: titles.get(j.projectId.toHexString()) ?? null,
      type: j.type,
      state: j.state,
      attempt: j.attempt ?? 1,
      errorCode: j.error?.code ?? null,
      createdAt: j.createdAt.toISOString(),
      finishedAt: iso(j.finishedAt),
    })),
    deletion:
      deletion && eraseAfter
        ? { requestedAt: deletion.requestedAt.toISOString(), eraseAfter: eraseAfter.toISOString(), daysLeft: daysLeftUntil(eraseAfter, now), canRestore: eraseAfter.getTime() > now.getTime() }
        : null,
    suspension: suspension ? { reason: suspension.data?.reason ?? "", at: suspension.at.toISOString() } : null,
    resetLink,
  };
}

/** Whole days left before the erase ("N days left to restore"); 0 once it is due. */
export function daysLeftUntil(eraseAfter: Date, now: Date): number {
  return Math.max(0, Math.ceil((eraseAfter.getTime() - now.getTime()) / DAY_MS));
}

export type SetUserStatusResult = {
  user: AdminUserResource;
  /** Waiting publish jobs cancelled by a suspension: send `job.cancelled` for each AFTER the commit. */
  cancelledJobIds: ObjectId[];
  /** What happened (for the page's message); "unchanged" = it already had that status. */
  change: "suspended" | "reactivated" | "restored" | "unchanged";
};

/**
 * I6. `suspended` (reason required) or `active` (reactivate a suspended account, restore a deleting one
 * before its `eraseAfter`). Never your own account, never an admin or manager account (`staff`). Each
 * change is one transaction with its audit entry.
 */
export async function setUserStatus(
  db: Db,
  input: { adminId: string; userId: string; status: "active" | "suspended"; reason?: string | null; now?: Date },
): Promise<SetUserStatusResult> {
  const now = input.now ?? new Date();
  const id = toObjectId(input.userId, ADMIN_MESSAGES.USER_NOT_FOUND);
  const adminId = toObjectId(input.adminId, ADMIN_MESSAGES.USER_NOT_FOUND);
  if (id.equals(adminId)) throw new AdminActionError("INVALID_STATE", input.status === "suspended" ? ADMIN_MESSAGES.SELF : ADMIN_MESSAGES.SELF_CHANGE, { reason: "self" });
  const current = await users(db).findOne({ _id: id }, { projection: { status: 1, role: 1 } });
  if (!current) throw new AdminActionError("NOT_FOUND", ADMIN_MESSAGES.USER_NOT_FOUND);
  if (isStaffRole(toUserRole(current.role))) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.STAFF, { reason: "staff" });

  let cancelledJobIds: ObjectId[] = [];
  let change: SetUserStatusResult["change"] = "unchanged";
  if (input.status === "suspended") {
    if (current.status === "deleting") throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.DELETING, { reason: "deleting" });
    if (current.status === "active") {
      const reason = (input.reason ?? "").normalize("NFC").trim();
      if (reason === "" || reason.length > SUSPEND_REASON_MAX) {
        throw new AdminActionError("INVALID_INPUT", "Please check the highlighted fields.", { issues: [{ path: "reason", message: `enter a reason (1 to ${SUSPEND_REASON_MAX} characters)` }] });
      }
      cancelledJobIds = await suspendUser(db, { id, adminId, reason, now });
      change = "suspended";
    }
  } else if (current.status === "suspended") {
    await inTransaction(db, async (session) => {
      const moved = await users(db).updateOne({ _id: id, status: "suspended", role: { $nin: [...STAFF_ROLES] } }, { $set: { status: "active", lockedUntil: null, failedLoginCount: 0, updatedAt: now } }, { session });
      if (moved.modifiedCount !== 1) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.CHANGED, { reason: "changed" });
      await db.collection(AUDIT_LOGS_COLLECTION).insertOne(audit(adminId, "user.reactivated", { type: "user", id }, {}, now), { session });
    });
    change = "reactivated";
  } else if (current.status === "deleting") {
    const request = await pendingDeletion(db, id);
    if (!request || !request.eraseAfter || request.eraseAfter.getTime() <= now.getTime()) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.ERASE_DUE, { reason: "erase_due" });
    // F34 review N2: the restore also clears the login lock (like reactivate). It returns false, or throws
    // AccountStateChangedError, when the request or the user changed meanwhile → "changed" (409), never a 500.
    let restored = false;
    try {
      restored = await restoreAccount(db, { requestId: request._id, ownerId: id, now, via: "admin", actorId: adminId, clearLoginLock: true });
    } catch (error) {
      if (!(error instanceof AccountStateChangedError)) throw error;
      restored = false;
    }
    if (!restored) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.CHANGED, { reason: "changed" });
    change = "restored";
  }
  const after = await users(db).findOne({ _id: id }, { projection: USER_PROJECTION });
  if (!after) throw new AdminActionError("NOT_FOUND", ADMIN_MESSAGES.USER_NOT_FOUND);
  const [user] = await toAdminUsers(db, [after], now);
  return { user: user!, cancelledJobIds, change };
}

/** I6 suspend, ONE transaction (DATABASE.md §7.2 row 16). Returns the cancelled waiting publish jobs. */
async function suspendUser(db: Db, input: { id: ObjectId; adminId: ObjectId; reason: string; now: Date }): Promise<ObjectId[]> {
  const { id, now } = input;
  return inTransaction(db, async (session) => {
    const user = await users(db).findOne({ _id: id }, { session, projection: { status: 1, role: 1 } });
    // Made a manager or admin at the same moment (I16 writes the same user, so one of the two retries).
    if (user && isStaffRole(toUserRole(user.role))) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.STAFF, { reason: "staff" });
    if (!user || user.status !== "active") throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.CHANGED, { reason: "changed" });
    // Like B3: never while a post is being published (the running job could post afterwards).
    if (await hasPostInFlight(db, { ownerId: id }, session)) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.POST_IN_FLIGHT, { reason: "post_publishing" });
    const moved = await users(db).updateOne({ _id: id, status: "active", role: { $nin: [...STAFF_ROLES] } }, { $set: { status: "suspended", updatedAt: now } }, { session });
    if (moved.modifiedCount !== 1) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.CHANGED, { reason: "changed" });
    await db.collection("session").deleteMany({ userId: id }, { session });

    // The waiting publish jobs of scheduled posts are cancelled by invalidateOpenPosts; remember them for the events.
    const waiting = await db
      .collection<PostDocument>(POSTS_COLLECTION)
      .find({ ownerId: id, state: "scheduled", jobId: { $ne: null } }, { session, projection: { jobId: 1 } })
      .toArray();
    await invalidateOpenPosts(db, session, { ownerId: id, reason: "account_suspended", now });
    const cancelled = waiting.length
      ? (await db.collection<JobDocument>(JOBS_COLLECTION).find({ _id: { $in: waiting.map((p) => p.jobId!) }, ownerId: id, state: "cancelled" }, { session, projection: { _id: 1 } }).toArray()).map((j) => j._id)
      : [];
    await db.collection(JOBS_COLLECTION).updateMany({ ownerId: id, state: { $in: ["queued", "running"] }, cancelRequestedAt: null }, { $set: { cancelRequestedAt: now, updatedAt: now } }, { session });
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne(audit(input.adminId, "user.suspended", { type: "user", id }, { reason: input.reason }, now), { session });
    return cancelled;
  });
}

// ---------- I16 role ----------

export type SetUserRoleResult = { user: AdminUserResource; change: "changed" | "unchanged" };

/**
 * I16 (admins only; the API checks that). `creator` | `manager` | `admin` for another user. ONE transaction:
 * a conditional write on the user (the role as read, and `status: active` when promoting) + audit
 * `user.role_changed` `{ from, to }` with the admin as the actor (no email). The same role → unchanged, no
 * audit. Refused: your own role (`self`), promoting an account that isn't `active` (`not_active`), the user
 * changed meanwhile (`changed`). Making someone a creator works in any status.
 */
export async function setUserRole(db: Db, input: { adminId: string; userId: string; role: UserRole; now?: Date }): Promise<SetUserRoleResult> {
  const now = input.now ?? new Date();
  const id = toObjectId(input.userId, ADMIN_MESSAGES.USER_NOT_FOUND);
  const adminId = toObjectId(input.adminId, ADMIN_MESSAGES.USER_NOT_FOUND);
  if (id.equals(adminId)) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.SELF_ROLE, { reason: "self" });
  const current = await users(db).findOne({ _id: id }, { projection: { status: 1, role: 1 } });
  if (!current) throw new AdminActionError("NOT_FOUND", ADMIN_MESSAGES.USER_NOT_FOUND);
  const from = toUserRole(current.role);
  let change: SetUserRoleResult["change"] = "unchanged";
  if (from !== input.role) {
    const promoting = input.role !== "creator";
    if (promoting && current.status !== "active") throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.ROLE_NOT_ACTIVE, { reason: "not_active" });
    await inTransaction(db, async (session) => {
      // The stored value exactly as read (a missing role matches null), so a change meanwhile is refused.
      const filter: Document = { _id: id, role: current.role ?? null, ...(promoting ? { status: "active" } : {}) };
      const moved = await users(db).updateOne(filter, { $set: { role: input.role, updatedAt: now } }, { session });
      if (moved.modifiedCount !== 1) throw new AdminActionError("INVALID_STATE", ADMIN_MESSAGES.CHANGED, { reason: "changed" });
      await db.collection(AUDIT_LOGS_COLLECTION).insertOne(audit(adminId, "user.role_changed", { type: "user", id }, { from, to: input.role }, now), { session });
    });
    change = "changed";
  }
  const after = await users(db).findOne({ _id: id }, { projection: USER_PROJECTION });
  if (!after) throw new AdminActionError("NOT_FOUND", ADMIN_MESSAGES.USER_NOT_FOUND);
  const [user] = await toAdminUsers(db, [after], now);
  return { user: user!, change };
}

// ---------- Ops CLI: make-admin ----------

export type MakeAdminPlan = { ok: true; user: { _id: ObjectId; email: string; status: UserStatus; role: string } } | { ok: false; reason: string };

/** The account to promote (by lowercased email), or why there is nothing to do. */
export async function findMakeAdminTarget(db: Db, email: string): Promise<MakeAdminPlan> {
  const user = await users(db).findOne({ email }, { projection: { email: 1, status: 1, role: 1 } });
  if (!user) return { ok: false, reason: `No account with the email ${email}. Sign up first (the email must be on the invite list).` };
  if (user.role === "admin") return { ok: false, reason: `${email} is already an admin.` };
  if (user.status !== "active") return { ok: false, reason: `${email} is ${user.status}, not active.` };
  return { ok: true, user: { _id: user._id, email: user.email, status: user.status, role: user.role ?? "creator" } };
}

/** make-admin --apply: one transaction, role `admin` + audit `user.made_admin` (`via: ops_cli`). False when it changed meanwhile. */
export async function makeAdmin(db: Db, input: { userId: ObjectId; now?: Date }): Promise<boolean> {
  const now = input.now ?? new Date();
  return inTransaction(db, async (session) => {
    const moved = await users(db).updateOne({ _id: input.userId, status: "active", role: { $ne: "admin" } }, { $set: { role: "admin", updatedAt: now } }, { session });
    if (moved.modifiedCount !== 1) return false;
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne(audit(null, "user.made_admin", { type: "user", id: input.userId }, { via: "ops_cli" }, now), { session });
    return true;
  });
}
