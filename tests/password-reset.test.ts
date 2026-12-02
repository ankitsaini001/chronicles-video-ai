import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  API_RATE_LIMITS,
  AUTH_RATE_LIMITS,
  AdminActionError,
  canResetPassword,
  createAdminResetLink,
  createEmailResetLink,
  findResetEmailRecipient,
  isResetTokenLive,
  isResetTokenShape,
  newResetToken,
  openResetLinkOf,
  PASSWORD_RESET,
  releaseResetEmail,
  RESET_MESSAGES,
  reserveResetEmail,
  resetEmailDay,
  resetEmailsSentToday,
  resetIdentifier,
  resetPasswordWithToken,
  retireOlderResetLinks,
  type RateLimitResult,
} from "@bytereel/db";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { CreateResetLinkBodySchema, toAdminProblem } from "../apps/web/lib/admin/api";
import { ApiResult, handleApiRequest, type ApiDeps, type ApiEndpoint } from "../apps/web/lib/api/v1";
import { checkResetPasswordBody, checkResetRequestBody, handleAuthRequest, type AuthHandlerDeps } from "../apps/web/lib/auth/handler";
import { AUTH_MESSAGES } from "../apps/web/lib/auth/messages";
import { resetPageUrl, sendPasswordResetEmail, type ResetEmailDeps } from "../apps/web/lib/auth/password-reset";
import type { SessionUser } from "../apps/web/lib/auth/session";
import { formatFrom, readEmailConfig } from "../apps/web/lib/email/config";
import { passwordResetEmail, RESET_EMAIL_NOTE, RESET_EMAIL_SUBJECT } from "../apps/web/lib/email/reset-email";
import { EmailSendError, RESEND_URL, sendEmail, type EmailMessage } from "../apps/web/lib/email/send";
import { SITE } from "../apps/web/lib/site";
import { withTempDir } from "./helpers";

// F35 Forgot password (email) + admin reset link: the token, one live link per user, the A7 checks (same
// answer for every email, limits, the app-wide daily cap, not switched on), the after-the-answer sending, the
// A6 transaction's effects (one-time, every session deleted, lock cleared, audit with `via`), I7's rules, the
// email itself, and the email settings (Resend / local outbox, never the outbox in production).
// The database is a small hand-made fake (like tests/admin-roles.test.ts); the real transactions run end to
// end in tools/e2e/f35-reset-password.ts on bytereel_test.

const ADMIN_ID = "67330c1a9f1e4b2a7c0d1e01";
const USER_ID = "67330c1a9f1e4b2a7c0d1e02";
const APP = "http://localhost:3230";

// ---------- a tiny in-memory stand-in for the MongoDB calls these functions make ----------

type Doc = Record<string, any>;

function matchValue(have: unknown, want: unknown): boolean {
  if (want !== null && typeof want === "object" && "$ne" in want) return !matchValue(have, (want as { $ne: unknown }).$ne);
  if (want !== null && typeof want === "object" && "$in" in want) return ((want as { $in: unknown[] }).$in).some((x) => matchValue(have, x));
  if (want instanceof ObjectId) return have instanceof ObjectId && have.equals(want);
  if (want instanceof Date) return have instanceof Date && have.getTime() === want.getTime();
  if (want !== null && typeof want === "object") {
    const w = want as Record<string, unknown>;
    if ("$regex" in w) return typeof have === "string" && new RegExp(String(w.$regex)).test(have);
    if ("$gt" in w) return have !== undefined && have !== null && (have as number) > (w.$gt as number);
    if ("$lt" in w) return have !== undefined && have !== null && (have as number) < (w.$lt as number);
  }
  if (want === null) return have === null || have === undefined;
  return have === want;
}
const matches = (doc: Doc, filter: Doc) => Object.entries(filter).every(([k, v]) => matchValue(doc[k], v));

class FakeCollection {
  docs: Doc[] = [];
  async findOne(filter: Doc, options: { sort?: Doc } = {}) {
    const found = this.docs.filter((d) => matches(d, filter));
    if (options.sort?.expiresAt === -1) found.sort((a, b) => b.expiresAt - a.expiresAt);
    return found[0] ?? null;
  }
  async findOneAndDelete(filter: Doc) {
    const i = this.docs.findIndex((d) => matches(d, filter));
    return i === -1 ? null : this.docs.splice(i, 1)[0]!;
  }
  async deleteMany(filter: Doc) {
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => !matches(d, filter));
    return { deletedCount: before - this.docs.length };
  }
  async deleteOne(filter: Doc) {
    const i = this.docs.findIndex((d) => matches(d, filter));
    if (i !== -1) this.docs.splice(i, 1);
    return { deletedCount: i === -1 ? 0 : 1 };
  }
  async insertOne(doc: Doc) {
    if (doc._id !== undefined && this.docs.some((d) => matchValue(d._id, doc._id))) throw Object.assign(new Error("dup"), { code: 11000 });
    this.docs.push({ ...doc });
    return { insertedId: doc._id };
  }
  apply(doc: Doc, update: Doc) {
    Object.assign(doc, update.$set ?? {});
    for (const [k, v] of Object.entries(update.$inc ?? {})) doc[k] = (doc[k] ?? 0) + (v as number);
  }
  async updateOne(filter: Doc, update: Doc) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    this.apply(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }
  async findOneAndUpdate(filter: Doc, update: Doc, options: { upsert?: boolean } = {}) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (doc) {
      this.apply(doc, update);
      return doc;
    }
    if (!options.upsert) return null;
    const fresh: Doc = { _id: filter._id, ...(update.$setOnInsert ?? {}) };
    await this.insertOne(fresh);
    const stored = this.docs[this.docs.length - 1]!;
    this.apply(stored, { $inc: update.$inc });
    return stored;
  }
}

function fakeDb() {
  const collections = new Map<string, FakeCollection>();
  const col = (name: string) => {
    if (!collections.has(name)) collections.set(name, new FakeCollection());
    return collections.get(name)!;
  };
  const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: async () => undefined };
  const db = { client: { startSession: () => session }, collection: col } as never;
  const userId = new ObjectId(USER_ID);
  col("user").docs.push(
    { _id: new ObjectId(ADMIN_ID), email: "founder@example.com", role: "admin", status: "active" },
    { _id: userId, email: "riya@example.com", status: "active", failedLoginCount: 12, lockedUntil: new Date(Date.now() + 600_000) },
  );
  col("account").docs.push({ _id: new ObjectId(), userId, providerId: "credential", password: "old-hash" });
  col("session").docs.push({ _id: new ObjectId(), userId, token: "s1" }, { _id: new ObjectId(), userId, token: "s2" }, { _id: new ObjectId(), userId: new ObjectId(ADMIN_ID), token: "a1" });
  return { db, col, userId, user: col("user").docs[1]! };
}

// ---------- the token and one live link ----------

describe("the reset token", () => {
  it("is 32 random bytes in base64url (43 characters), different every time", () => {
    const tokens = new Set(Array.from({ length: 200 }, () => newResetToken()));
    expect(tokens.size).toBe(200);
    for (const t of tokens) {
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(t, "base64url")).toHaveLength(32);
      expect(isResetTokenShape(t)).toBe(true);
    }
    for (const bad of ["", "x".repeat(42), "x".repeat(44), `${"x".repeat(42)}=`, `${"x".repeat(42)}/`, 12, null]) expect(isResetTokenShape(bad)).toBe(false);
  });

  it("valid 1 hour; only active or suspended accounts", () => {
    expect(PASSWORD_RESET.linkSeconds).toBe(3600);
    expect([canResetPassword("active"), canResetPassword("suspended"), canResetPassword("deleting"), canResetPassword(undefined)]).toEqual([true, true, false, false]);
  });
});

describe("one live link per user", () => {
  it("the admin link deletes the older ones (also the email's), stores value = user id + via admin, audits without the token", async () => {
    const { db, col } = fakeDb();
    const now = new Date("2026-12-02T10:00:00Z");
    const first = await createEmailResetLink(db, { userId: new ObjectId(USER_ID), now });
    expect(first).not.toBeNull();
    expect(col("verification").docs).toHaveLength(1);
    const link = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID, now });
    const rows = col("verification").docs;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ identifier: resetIdentifier(link.token), value: USER_ID, via: "admin" });
    expect(JSON.stringify(rows)).not.toContain(link.token);
    expect(rows[0]!.expiresAt.getTime() - now.getTime()).toBe(3_600_000);
    expect(link.expiresAt.toISOString()).toBe("2026-12-02T11:00:00.000Z");
    const audit = col("auditLogs").docs;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "user.password_reset_link_created", data: {} });
    expect((audit[0]!.actorId as ObjectId).toHexString()).toBe(ADMIN_ID);
    expect(JSON.stringify(audit)).not.toContain(link.token);
  });

  it("review NICE 3: an email link keeps the older (admin) link until the email is sent; then only the new one; another user's link stays", async () => {
    const { db, col } = fakeDb();
    col("verification").docs.push({ _id: new ObjectId(), identifier: "reset-password:other", value: ADMIN_ID, expiresAt: new Date(Date.now() + 1000) });
    const admin = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID });
    const email = await createEmailResetLink(db, { userId: new ObjectId(USER_ID) });
    const mine = () => col("verification").docs.filter((d) => d.value === USER_ID);
    expect(mine()).toHaveLength(2);
    expect(await isResetTokenLive(db, admin.token)).toBe(true);
    await retireOlderResetLinks(db, { userId: new ObjectId(USER_ID), keepRowId: email!.rowId });
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toMatchObject({ via: "email", identifier: resetIdentifier(email!.token) });
    expect(await isResetTokenLive(db, admin.token)).toBe(false);
    expect(await isResetTokenLive(db, email!.token)).toBe(true);
    expect(col("verification").docs.filter((d) => d.value === ADMIN_ID)).toHaveLength(1);
  });

  it("review NICE 7: only the token's SHA-256 is stored (base64url), and lookups hash the incoming token", async () => {
    const { db, col } = fakeDb();
    const link = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID });
    const stored = col("verification").docs[0]!.identifier as string;
    expect(stored).toBe(`reset-password:${createHash("sha256").update(link.token).digest("base64url")}`);
    expect(stored).not.toContain(link.token);
    // A row holding the plain token (as Better Auth would write it) never matches.
    col("verification").docs[0]!.identifier = `reset-password:${link.token}`;
    expect(await isResetTokenLive(db, link.token)).toBe(false);
    expect(await resetPasswordWithToken(db, { token: link.token, passwordHash: "h" })).toEqual({ ok: false });
  });

  it("review NICE 4: the status check is a guarded write on the user (updatedAt set), so it conflicts with B3", async () => {
    const { db, col, user } = fakeDb();
    const now = new Date("2026-12-02T10:00:00Z");
    await createEmailResetLink(db, { userId: new ObjectId(USER_ID), now });
    expect(user.updatedAt).toEqual(now);
    const later = new Date("2026-12-02T10:05:00Z");
    await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID, now: later });
    expect(user.updatedAt).toEqual(later);
    user.status = "deleting";
    expect(await createEmailResetLink(db, { userId: new ObjectId(USER_ID) })).toBeNull();
    expect(col("verification").docs).toHaveLength(1);
  });

  it("I5 shows only the open link's expiry, never the link; an expired one is not open", async () => {
    const { db, col } = fakeDb();
    expect(await openResetLinkOf(db, new ObjectId(USER_ID))).toBeNull();
    const link = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID });
    const open = await openResetLinkOf(db, new ObjectId(USER_ID));
    expect(open).toEqual({ expiresAt: link.expiresAt.toISOString() });
    expect(JSON.stringify(open)).not.toContain(link.token);
    col("verification").docs[0]!.expiresAt = new Date(Date.now() - 1000);
    expect(await openResetLinkOf(db, new ObjectId(USER_ID))).toBeNull();
  });
});

// ---------- I7 ----------

const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(() => null).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AdminActionError);
  const e = error as AdminActionError;
  return { code: e.code, reason: (e.details as { reason?: string } | undefined)?.reason, message: e.message };
};

describe("I7 admin reset link", () => {
  it("never your own account (409 self: use Settings → Change password)", async () => {
    const { db, col } = fakeDb();
    expect(await refusal(createAdminResetLink(db, { adminId: ADMIN_ID, userId: ADMIN_ID }))).toEqual({ code: "INVALID_STATE", reason: "self", message: RESET_MESSAGES.SELF });
    expect(RESET_MESSAGES.SELF).toBe("Use Settings → Change password.");
    expect(col("verification").docs).toHaveLength(0);
  });

  it("a deleting account → 409 deleting, nothing saved; a missing user or bad id → 404", async () => {
    const { db, col, user } = fakeDb();
    user.status = "deleting";
    expect(await refusal(createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID }))).toMatchObject({ code: "INVALID_STATE", reason: "deleting" });
    expect(col("verification").docs).toHaveLength(0);
    expect(col("auditLogs").docs).toHaveLength(0);
    expect((await refusal(createAdminResetLink(db, { adminId: ADMIN_ID, userId: "67330c1a9f1e4b2a7c0d1e99" }))).code).toBe("NOT_FOUND");
    expect((await refusal(createAdminResetLink(db, { adminId: ADMIN_ID, userId: "nope" }))).code).toBe("NOT_FOUND");
  });

  it("a suspended account gets a link (they still can't log in until reactivated)", async () => {
    const { db, user } = fakeDb();
    user.status = "suspended";
    const link = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID });
    expect(isResetTokenShape(link.token)).toBe(true);
  });

  it("refusals map to 409 / 404 in the API; the body must be {}", () => {
    expect(() => toAdminProblem(new AdminActionError("INVALID_STATE", RESET_MESSAGES.SELF, { reason: "self" }))).toThrow(expect.objectContaining({ status: 409, details: { reason: "self" } }));
    expect(CreateResetLinkBodySchema.safeParse({}).success).toBe(true);
    expect(CreateResetLinkBodySchema.safeParse({ userId: USER_ID }).success).toBe(false);
  });

  const sessionUser = (role: "creator" | "manager" | "admin"): SessionUser => ({ id: ADMIN_ID, name: "A", email: "a@example.com", role, timezone: "Asia/Kolkata", defaultLanguage: "en", defaultVoiceGender: "female", createdAt: "2026-11-12T04:30:00.000Z" });
  const apiDeps = (role: "creator" | "manager" | "admin"): ApiDeps => ({
    appOrigins: [APP],
    getUser: async () => sessionUser(role),
    hitRateLimit: async (rule) => ({ allowed: true, count: 1, limit: rule.limit, resetsAt: new Date(), retryAfterSeconds: 1 }),
    logError: () => undefined,
  });
  const endpoint: ApiEndpoint<Record<string, never>> = { access: "admin", rateLimit: API_RATE_LIMITS.adminPerUser, body: CreateResetLinkBodySchema, handle: async () => new ApiResult(201, { url: "x", expiresAt: "y" }) };
  const post = () => new Request(`${APP}/api/v1/admin/users/${USER_ID}/password-reset-links`, { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: "{}" });

  it("admins only: a manager gets 403 admin_only 'Only an admin can do this.', a creator 403 too; an admin 201", async () => {
    const manager = await handleApiRequest(post(), endpoint, apiDeps("manager"));
    expect(manager.status).toBe(403);
    expect((await manager.json()).error).toMatchObject({ code: "FORBIDDEN", message: "Only an admin can do this.", details: { reason: "admin_only" } });
    expect((await handleApiRequest(post(), endpoint, apiDeps("creator"))).status).toBe(403);
    expect((await handleApiRequest(post(), endpoint, apiDeps("admin"))).status).toBe(201);
  });

  it("the route file is admin-only and builds the link from the app's own address", () => {
    const file = path.join(import.meta.dirname, "..", "apps", "web", "app", "api", "v1", "admin", "users", "[userId]", "password-reset-links", "route.ts");
    const text = readFileSync(file, "utf8");
    expect(text).toContain('access: "admin"');
    expect(text).toContain("settings.config.appOrigin");
    expect(resetPageUrl("https://app.example", "abc_-")).toBe("https://app.example/reset-password?token=abc_-");
  });
});

// ---------- A6 ----------

describe("A6 resetPasswordWithToken (one transaction)", () => {
  it("success: link deleted (one-time), password set, EVERY session of the user deleted, lock cleared, audit with via", async () => {
    const { db, col, user } = fakeDb();
    const email = await createEmailResetLink(db, { userId: new ObjectId(USER_ID) });
    const out = await resetPasswordWithToken(db, { token: email!.token, passwordHash: "new-hash" });
    expect(out).toMatchObject({ ok: true, via: "email" });
    expect(col("verification").docs).toHaveLength(0);
    expect(col("account").docs[0]!.password).toBe("new-hash");
    expect(col("session").docs.map((s) => s.token)).toEqual(["a1"]);
    expect(user.failedLoginCount).toBe(0);
    expect(user.lockedUntil).toBeNull();
    const audit = col("auditLogs").docs.find((a) => a.action === "user.password_reset");
    expect(audit).toMatchObject({ data: { via: "email" } });
    expect(JSON.stringify(audit)).not.toContain(email!.token);
    // A second use of the same link: invalid, nothing changes.
    col("account").docs[0]!.password = "after";
    expect(await resetPasswordWithToken(db, { token: email!.token, passwordHash: "again" })).toEqual({ ok: false });
    expect(col("account").docs[0]!.password).toBe("after");
  });

  it("an admin link is audited via admin", async () => {
    const { db, col } = fakeDb();
    const link = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID });
    expect(await resetPasswordWithToken(db, { token: link.token, passwordHash: "h" })).toMatchObject({ ok: true, via: "admin" });
    expect(col("auditLogs").docs.at(-1)).toMatchObject({ action: "user.password_reset", data: { via: "admin" } });
  });

  it("an expired link: invalid, the row is deleted, the password and sessions stay", async () => {
    const { db, col } = fakeDb();
    const link = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID, now: new Date(Date.now() - 2 * 3_600_000) });
    expect(await isResetTokenLive(db, link.token)).toBe(false);
    expect(await resetPasswordWithToken(db, { token: link.token, passwordHash: "h" })).toEqual({ ok: false });
    expect(col("verification").docs).toHaveLength(0);
    expect(col("account").docs[0]!.password).toBe("old-hash");
    expect(col("session").docs).toHaveLength(3);
  });

  it("a deleting account's link never works; a suspended one's does (they still can't log in)", async () => {
    const { db, col, user } = fakeDb();
    const link = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID });
    user.status = "deleting";
    expect(await isResetTokenLive(db, link.token)).toBe(false);
    expect(await resetPasswordWithToken(db, { token: link.token, passwordHash: "h" })).toEqual({ ok: false });
    expect(col("account").docs[0]!.password).toBe("old-hash");

    user.status = "suspended";
    const again = await createAdminResetLink(db, { adminId: ADMIN_ID, userId: USER_ID });
    expect(await isResetTokenLive(db, again.token)).toBe(true);
    expect((await resetPasswordWithToken(db, { token: again.token, passwordHash: "h2" })).ok).toBe(true);
    expect(user.status).toBe("suspended");
  });

  it("an unknown or badly shaped token: invalid without a lookup", async () => {
    const { db } = fakeDb();
    expect(await resetPasswordWithToken(db, { token: newResetToken(), passwordHash: "h" })).toEqual({ ok: false });
    expect(await resetPasswordWithToken(db, { token: "short", passwordHash: "h" })).toEqual({ ok: false });
    expect(await isResetTokenLive(db, "short")).toBe(false);
  });
});

// ---------- the reset email recipient and the daily cap ----------

describe("who gets an email; the app-wide daily cap", () => {
  it("only active or suspended accounts; never an unknown email or a deleting account", async () => {
    const { db, user } = fakeDb();
    expect(await findResetEmailRecipient(db, "riya@example.com")).not.toBeNull();
    expect(await findResetEmailRecipient(db, "nobody@example.com")).toBeNull();
    user.status = "suspended";
    expect(await findResetEmailRecipient(db, "riya@example.com")).not.toBeNull();
    user.status = "deleting";
    expect(await findResetEmailRecipient(db, "riya@example.com")).toBeNull();
    expect(await createEmailResetLink(db, { userId: new ObjectId(USER_ID) })).toBeNull();
  });

  it("the limits: 3 per email per India day (default, its own counter name), 10 per IP per hour, A6 5 per 15 minutes per IP, 50 emails per India day", () => {
    expect(AUTH_RATE_LIMITS.resetEmailPerEmail).toEqual({ name: "reset-email-email-day", limit: 3, windowSeconds: 86_400, offsetSeconds: 19_800 });
    expect(AUTH_RATE_LIMITS.resetEmailPerIp).toEqual({ name: "reset-email-ip", limit: 10, windowSeconds: 3600 });
    expect(AUTH_RATE_LIMITS.resetPasswordPerIp).toEqual({ name: "reset-password-ip", limit: 5, windowSeconds: 900 });
    expect(PASSWORD_RESET.emailsPerDay).toBe(50);
  });

  it("review S2: a daily limit of 0 never takes a place, not even on a fresh day (no counter yet)", async () => {
    const { db, col } = fakeDb();
    expect(await reserveResetEmail(db, new Date("2026-12-02T10:00:00Z"), 0)).toEqual({ ok: false });
    expect(col("rateLimits").docs).toHaveLength(0);
  });

  it("review S2: switched to 0 between the request and the send → nothing sent, no link, no place taken", async () => {
    const { db, col } = fakeDb();
    let perDay = 50;
    const sent: EmailMessage[] = [];
    const deps: ResetEmailDeps = {
      findRecipient: (email) => findResetEmailRecipient(db, email),
      // As the route does: the limit is read again at reserve time.
      reserve: async () => reserveResetEmail(db, new Date(), perDay),
      release: (key) => releaseResetEmail(db, key),
      createLink: (userId) => createEmailResetLink(db, { userId }),
      cancelLink: async () => undefined,
      retireOlderLinks: async () => undefined,
      recordSent: async () => undefined,
      send: async (message) => void sent.push(message),
      appOrigin: APP,
      logError: () => undefined,
    };
    perDay = 0; // an admin saved 0 after A7 answered 200
    expect(await sendPasswordResetEmail("riya@example.com", deps)).toBe("daily_limit");
    expect(sent).toEqual([]);
    expect(col("verification").docs).toHaveLength(0);
    expect(col("rateLimits").docs).toHaveLength(0);
    perDay = 50;
    expect(await sendPasswordResetEmail("riya@example.com", deps)).toBe("sent");
    expect(sent).toHaveLength(1);
  });

  it("the day is the India day (midnight IST = 18:30 UTC)", () => {
    expect(resetEmailDay(new Date("2026-12-02T18:29:59Z"))).toEqual({ key: "reset-email-day:app:2026-12-02", endsAt: new Date("2026-12-02T18:30:00Z") });
    expect(resetEmailDay(new Date("2026-12-02T18:30:00Z"))).toEqual({ key: "reset-email-day:app:2026-12-03", endsAt: new Date("2026-12-03T18:30:00Z") });
  });

  it("reserve takes a place only below the cap; release gives it back (only sent emails count)", async () => {
    const { db } = fakeDb();
    const now = new Date("2026-12-02T10:00:00Z");
    for (let i = 0; i < 3; i++) expect((await reserveResetEmail(db, now, 3)).ok).toBe(true);
    expect(await resetEmailsSentToday(db, now)).toBe(3);
    expect(await reserveResetEmail(db, now, 3)).toEqual({ ok: false });
    await releaseResetEmail(db, resetEmailDay(now).key);
    expect(await resetEmailsSentToday(db, now)).toBe(2);
    expect((await reserveResetEmail(db, now, 3)).ok).toBe(true);
    // The next India day starts at 0 again.
    expect(await resetEmailsSentToday(db, new Date("2026-12-02T19:00:00Z"))).toBe(0);
  });
});

// ---------- A7 and A6 in the route handler ----------

function limit(allowed: boolean, retryAfterSeconds = 77): RateLimitResult {
  return { allowed, count: allowed ? 1 : 99, limit: 3, resetsAt: new Date(), retryAfterSeconds };
}

function handlerDeps(options: { configured?: boolean; ip?: boolean; email?: boolean; sent?: number; resetOk?: boolean; resetIp?: boolean; perAddress?: number; perDay?: number } = {}) {
  const later: string[] = [];
  const hits: string[] = [];
  const resets: { token: string; newPassword: string }[] = [];
  const forwarded: Request[] = [];
  const no = async () => limit(true);
  const d: AuthHandlerDeps = {
    appOrigins: [APP],
    trustForwardedFor: false,
    forward: async (r) => {
      forwarded.push(r);
      return Response.json({ ok: true });
    },
    hitSignUpLimit: no,
    hitSignInIpLimit: no,
    hitSignInEmailLimit: no,
    hitGetSessionLimit: no,
    getSessionUserId: async () => null,
    hitChangePasswordLimit: no,
    loginGuard: { getLock: async () => ({ locked: false }), recordFailure: async () => undefined, recordSuccess: async () => undefined },
    passwordReset: {
      emailConfigured: () => options.configured ?? true,
      hitEmailIpLimit: async (ip) => {
        hits.push(`ip:${ip}`);
        return limit(options.ip ?? true, 1800);
      },
      emailSettings: async () => ({ resetPerAddressPerDay: options.perAddress ?? 3, resetPerDayApp: options.perDay ?? 50 }),
      hitEmailLimit: async (email, max) => {
        hits.push(`email:${email}:${max}`);
        return limit(options.email ?? true, 900);
      },
      sentToday: async () => ({ sent: options.sent ?? 0, endsAt: new Date(Date.now() + 5 * 3_600_000) }),
      sendResetEmailLater: (email) => void later.push(email),
      hitResetIpLimit: async (ip) => {
        hits.push(`reset-ip:${ip}`);
        return limit(options.resetIp ?? true, 600);
      },
      resetPassword: async (token, newPassword) => {
        resets.push({ token, newPassword });
        return options.resetOk ?? true;
      },
    },
  };
  return { d, later, hits, resets, forwarded };
}

const post = (pathname: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${APP}${pathname}`, { method: "POST", headers: { origin: APP, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("A7 request a reset email (handler)", () => {
  it("a known and an unknown email get the SAME answer; the lookup and sending are left for after the answer", async () => {
    const known = handlerDeps();
    const unknown = handlerDeps();
    const a = await handleAuthRequest(post("/api/auth/request-password-reset", { email: " Riya@Example.com " }), known.d);
    const b = await handleAuthRequest(post("/api/auth/request-password-reset", { email: "nobody@example.com" }), unknown.d);
    expect([a.status, b.status]).toEqual([200, 200]);
    const [ja, jb] = [await a.text(), await b.text()];
    expect(ja).toBe(jb);
    expect(JSON.parse(ja)).toEqual({ status: true });
    expect([...a.headers.keys()].sort()).toEqual([...b.headers.keys()].sort());
    expect(known.later).toEqual(["riya@example.com"]);
    expect(unknown.later).toEqual(["nobody@example.com"]);
    expect(known.forwarded).toHaveLength(0);
    expect(known.hits).toEqual(["ip:untrusted-network", "email:riya@example.com:3"]);
  });

  it("not switched on → 503 EMAIL_NOT_CONFIGURED with the contact address, before anything is counted or sent", async () => {
    const { d, later, hits } = handlerDeps({ configured: false });
    const res = await handleAuthRequest(post("/api/auth/request-password-reset", { email: "riya@example.com" }), d);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: "EMAIL_NOT_CONFIGURED", message: `Password reset by email isn't switched on yet. Contact us at ${SITE.contactEmail}.` });
    expect(hits).toEqual([]);
    expect(later).toEqual([]);
  });

  it("over the IP limit (10 / h) or the per-address limit (India day) → 429 TOO_MANY_ATTEMPTS + Retry-After, nothing sent", async () => {
    for (const [opts, retry, message] of [
      [{ ip: false }, "1800", AUTH_MESSAGES.TOO_MANY_RESET_REQUESTS],
      [{ email: false }, "900", "Too many reset requests for this email. Please try again tomorrow."],
    ] as const) {
      const { d, later } = handlerDeps(opts);
      const res = await handleAuthRequest(post("/api/auth/request-password-reset", { email: "riya@example.com" }), d);
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe(retry);
      expect(await res.json()).toEqual({ code: "TOO_MANY_ATTEMPTS", message });
      expect(later).toEqual([]);
    }
  });

  it("the admin's settings: the per-address limit and the daily cap come from them", async () => {
    const { d, hits, later } = handlerDeps({ perAddress: 7, perDay: 20 });
    expect((await handleAuthRequest(post("/api/auth/request-password-reset", { email: "riya@example.com" }), d)).status).toBe(200);
    expect(hits).toContain("email:riya@example.com:7");
    expect(later).toEqual(["riya@example.com"]);
    const capped = handlerDeps({ perDay: 20, sent: 20 });
    expect((await handleAuthRequest(post("/api/auth/request-password-reset", { email: "riya@example.com" }), capped.d)).status).toBe(429);
    // A limit lowered below today's count: no more emails today.
    const lowered = handlerDeps({ perDay: 5, sent: 12 });
    const res = await handleAuthRequest(post("/api/auth/request-password-reset", { email: "x@example.com" }), lowered.d);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { code: string }).code).toBe("RESET_EMAIL_DAILY_LIMIT");
    expect(lowered.later).toEqual([]);
  });

  it("a daily limit of 0 = switched off: 503 EMAIL_RESET_OFF with the contact address, for every email, nothing counted or sent", async () => {
    for (const email of ["riya@example.com", "nobody@example.com"]) {
      const { d, later, hits } = handlerDeps({ perDay: 0 });
      const res = await handleAuthRequest(post("/api/auth/request-password-reset", { email }), d);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ code: "EMAIL_RESET_OFF", message: `Password reset by email is switched off for now. Contact us at ${SITE.contactEmail}.` });
      expect(hits).toEqual([]);
      expect(later).toEqual([]);
    }
  });

  it("the daily cap reached → 429 RESET_EMAIL_DAILY_LIMIT 'Too many reset emails today…' (same for every email)", async () => {
    const { d, later } = handlerDeps({ sent: 50 });
    const res = await handleAuthRequest(post("/api/auth/request-password-reset", { email: "riya@example.com" }), d);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ code: "RESET_EMAIL_DAILY_LIMIT", message: `Too many reset emails today. Try again tomorrow or contact us at ${SITE.contactEmail}.` });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(17_000);
    expect(later).toEqual([]);
    expect((await handleAuthRequest(post("/api/auth/request-password-reset", { email: "riya@example.com" }), handlerDeps({ sent: 49 }).d)).status).toBe(200);
  });

  it("strict body: only `email`; a bad email → 400 INVALID_EMAIL; wrong Origin → 403; not JSON → 400", async () => {
    expect(checkResetRequestBody({ email: "a@b.co" })).toEqual({ ok: true, value: { email: "a@b.co" } });
    expect(checkResetRequestBody({ email: "a@b.co", redirectTo: "https://evil.example" })).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(checkResetRequestBody({ email: "not-an-email" })).toMatchObject({ ok: false, code: "INVALID_EMAIL" });
    expect(checkResetRequestBody([])).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    const { d, later } = handlerDeps();
    expect((await handleAuthRequest(post("/api/auth/request-password-reset", { email: "a@b.co" }, { origin: "https://evil.example" }), d)).status).toBe(403);
    expect((await handleAuthRequest(post("/api/auth/request-password-reset", { email: "a@b.co" }, { "content-type": "text/plain" }), d)).status).toBe(400);
    expect((await handleAuthRequest(post("/api/auth/request-password-reset", "{oops"), d)).status).toBe(400);
    expect(later).toEqual([]);
  });
});

describe("A6 set a new password (handler)", () => {
  const token = newResetToken();

  it("200 { status: true } after the IP limit and the body check", async () => {
    const { d, resets, hits, forwarded } = handlerDeps();
    const res = await handleAuthRequest(post("/api/auth/reset-password", { token, newPassword: "Monsoon-Notes-77" }), d);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: true });
    expect(resets).toEqual([{ token, newPassword: "Monsoon-Notes-77" }]);
    expect(hits).toEqual(["reset-ip:untrusted-network"]);
    expect(forwarded).toHaveLength(0);
  });

  it("an unknown, used or expired link → 400 INVALID_TOKEN 'This reset link is invalid or has expired.'", async () => {
    const { d } = handlerDeps({ resetOk: false });
    const res = await handleAuthRequest(post("/api/auth/reset-password", { token, newPassword: "Monsoon-Notes-77" }), d);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "INVALID_TOKEN", message: "This reset link is invalid or has expired." });
  });

  it("over 5 per 15 minutes → 429 with Retry-After, the link not even tried", async () => {
    const { d, resets } = handlerDeps({ resetIp: false });
    const res = await handleAuthRequest(post("/api/auth/reset-password", { token, newPassword: "Monsoon-Notes-77" }), d);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("600");
    expect(resets).toEqual([]);
  });

  it.each([
    [{ token, newPassword: "short" }, "PASSWORD_TOO_SHORT"],
    [{ token, newPassword: "x".repeat(129) }, "PASSWORD_TOO_LONG"],
    [{ token: "too-short", newPassword: "Monsoon-Notes-77" }, "INVALID_TOKEN"],
    [{ token: 5, newPassword: "Monsoon-Notes-77" }, "INVALID_INPUT"],
    [{ token, newPassword: "Monsoon-Notes-77", callbackURL: "/x" }, "INVALID_INPUT"],
    [{ newPassword: "Monsoon-Notes-77" }, "INVALID_INPUT"],
  ])("refuses a bad body %# (%s) before the transaction", async (body, code) => {
    expect(checkResetPasswordBody(body)).toMatchObject({ ok: false, code });
    const { d, resets } = handlerDeps();
    const res = await handleAuthRequest(post("/api/auth/reset-password", body), d);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe(code);
    expect(resets).toEqual([]);
  });

  it("accepts 8 and 128 character passwords", () => {
    expect(checkResetPasswordBody({ token, newPassword: "12345678" }).ok).toBe(true);
    expect(checkResetPasswordBody({ token, newPassword: "x".repeat(128) }).ok).toBe(true);
  });
});

// ---------- sending after the answer ----------

function emailDeps(options: { recipient?: boolean; full?: boolean; sendFails?: boolean } = {}) {
  const calls: string[] = [];
  const sent: EmailMessage[] = [];
  const logs: string[] = [];
  const rowId = new ObjectId();
  const userId = new ObjectId(USER_ID);
  const deps: ResetEmailDeps = {
    findRecipient: async () => (options.recipient === false ? null : { id: userId }),
    reserve: async () => {
      calls.push("reserve");
      return options.full ? { ok: false } : { ok: true, key: "day" };
    },
    release: async () => void calls.push("release"),
    createLink: async () => {
      calls.push("create");
      return { token: "T".repeat(43), expiresAt: new Date(), rowId };
    },
    cancelLink: async () => void calls.push("cancel"),
    retireOlderLinks: async (_userId, keep) => void calls.push(`retire:${keep.equals(rowId)}`),
    recordSent: async () => void calls.push("audit"),
    send: async (message) => {
      if (options.sendFails) throw new EmailSendError(403, "validation_error");
      sent.push(message);
    },
    appOrigin: "http://localhost:3230",
    logError: (message, error) => void logs.push(`${message} ${String(error ?? "")}`),
  };
  return { deps, calls, sent, logs };
}

describe("sendPasswordResetEmail (after the answer)", () => {
  it("a known account: a place, a link, the email with the link, THEN the older links retired (keeping the new one), then the audit", async () => {
    const { deps, calls, sent } = emailDeps();
    expect(await sendPasswordResetEmail("riya@example.com", deps)).toBe("sent");
    expect(calls).toEqual(["reserve", "create", "retire:true", "audit"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("riya@example.com");
    expect(sent[0]!.text).toContain(`http://localhost:3230/reset-password?token=${"T".repeat(43)}`);
  });

  it("an unknown (or deleting) email: nothing at all, no place taken", async () => {
    const { deps, calls, sent } = emailDeps({ recipient: false });
    expect(await sendPasswordResetEmail("nobody@example.com", deps)).toBe("no_account");
    expect(calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("the day is full: nothing sent, logged without the address", async () => {
    const { deps, calls, sent, logs } = emailDeps({ full: true });
    expect(await sendPasswordResetEmail("riya@example.com", deps)).toBe("daily_limit");
    expect(calls).toEqual(["reserve"]);
    expect(sent).toEqual([]);
    expect(logs.join(" ")).not.toContain("riya");
  });

  it("Resend fails (a timeout too): only the NEW link is removed (older links stay), the place given back, logged without the address or the link", async () => {
    const { deps, calls, logs } = emailDeps({ sendFails: true });
    expect(await sendPasswordResetEmail("riya@example.com", deps)).toBe("failed");
    expect(calls).toEqual(["reserve", "create", "cancel", "release"]);
    const log = logs.join(" ");
    expect(log).toContain("HTTP 403, validation_error");
    expect(log).not.toContain("riya");
    expect(log).not.toContain("TTTT");
    // A Resend timeout counts as a failed send: same clean-up, the older link stays.
    const timedOut = emailDeps();
    timedOut.deps.send = async () => {
      throw new EmailSendError(null, "timeout");
    };
    expect(await sendPasswordResetEmail("riya@example.com", timedOut.deps)).toBe("failed");
    expect(timedOut.calls).toEqual(["reserve", "create", "cancel", "release"]);
    expect(timedOut.logs.join(" ")).toContain("no answer, timeout");
  });
});

// ---------- the email ----------

describe("the reset email", () => {
  const url = `http://localhost:3230/reset-password?token=${"a".repeat(43)}`;
  const mail = passwordResetEmail(url);

  it("subject with the product name; text and HTML both have the link, the note, nothing about the person", () => {
    expect(mail.subject).toBe(`Reset your ${SITE.name} password`);
    expect(RESET_EMAIL_SUBJECT).toBe(mail.subject);
    expect(RESET_EMAIL_NOTE).toBe("Works once, for 1 hour. If you didn't ask for this, ignore this email.");
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain(url);
      expect(part).toContain("Reset your password");
      expect(part).toContain("Works once, for 1 hour. If you didn");
      expect(part).toContain(SITE.name);
      expect(part).not.toContain("@");
    }
    expect(mail.html).toContain(">Reset password</a>");
    expect(mail.html).toContain("#f5a524");
  });

  it("no images, scripts, style sheets or tracking: only the two links to the page", () => {
    expect(mail.html).not.toMatch(/<img|<script|<link|<style|src=|url\(/i);
    expect(mail.html.match(/href="/g)).toHaveLength(2);
  });

  it("escapes the link in the HTML", () => {
    expect(passwordResetEmail('https://x.example/?a="<b>&c').html).toContain("https://x.example/?a=&quot;&lt;b&gt;&amp;c");
  });
});

// ---------- the email settings and the sender ----------

describe("email settings", () => {
  const root = path.join(import.meta.dirname, "..");
  const base = { MONGODB_DB: "bytereel", NODE_ENV: "development" } as NodeJS.ProcessEnv;

  it("nothing set → off (not switched on), no problem printed", () => {
    expect(readEmailConfig(base, root)).toEqual({ config: { mode: "off" }, problems: [] });
  });

  it("RESEND_API_KEY + EMAIL_FROM → resend; onboarding@resend.dev works; a bare address gets the product name", () => {
    const out = readEmailConfig({ ...base, RESEND_API_KEY: "re_test_123", EMAIL_FROM: "onboarding@resend.dev" }, root);
    expect(out.config).toEqual({ mode: "resend", apiKey: "re_test_123", from: `${SITE.name} <onboarding@resend.dev>` });
    expect(formatFrom("Team X <no-reply@x.example>")).toBe("Team X <no-reply@x.example>");
    expect(formatFrom("bad\r\nBcc: x@y.z")).toBeNull();
  });

  it("a key without EMAIL_FROM, or not a Resend key → off with a plain problem that never shows the key", () => {
    const noFrom = readEmailConfig({ ...base, RESEND_API_KEY: "re_secret_value" }, root);
    expect(noFrom.config.mode).toBe("off");
    expect(noFrom.problems.join(" ")).toContain("EMAIL_FROM is missing");
    const wrong = readEmailConfig({ ...base, RESEND_API_KEY: "sk_secret_value", EMAIL_FROM: "a@b.co" }, root);
    expect(wrong.config.mode).toBe("off");
    expect(JSON.stringify([noFrom.problems, wrong.problems])).not.toContain("secret_value");
  });

  it("EMAIL_OUTBOX_DIR on your computer → outbox inside the project (wins over Resend); outside the project → refused", () => {
    const out = readEmailConfig({ ...base, EMAIL_OUTBOX_DIR: "runs/email-outbox", RESEND_API_KEY: "re_x", EMAIL_FROM: "a@b.co" }, root);
    expect(out.config).toEqual({ mode: "outbox", dir: path.join(root, "runs", "email-outbox"), from: `${SITE.name} <a@b.co>` });
    for (const dir of ["/tmp/outbox", "../outside", "."]) {
      const bad = readEmailConfig({ ...base, EMAIL_OUTBOX_DIR: dir }, root);
      expect(bad.config.mode).toBe("off");
      expect(bad.problems.join(" ")).toContain("inside the project");
    }
  });

  it("production refuses EMAIL_OUTBOX_DIR (next start, Vercel): Resend if set, else off", () => {
    for (const env of [{ NODE_ENV: "production" }, { VERCEL: "1" }]) {
      const off = readEmailConfig({ ...base, ...env, EMAIL_OUTBOX_DIR: "runs/email-outbox" }, root);
      expect(off.config.mode).toBe("off");
      expect(off.problems.join(" ")).toContain("EMAIL_OUTBOX_DIR is only for your own computer");
      expect(readEmailConfig({ ...base, ...env, EMAIL_OUTBOX_DIR: "runs/email-outbox", RESEND_API_KEY: "re_x", EMAIL_FROM: "a@b.co" }, root).config.mode).toBe("resend");
    }
  });

  it("the test server: E2E_FAKE_EMAIL=1 allows the outbox in a production build only on bytereel_test + localhost:3230–3239; never the real Resend there", () => {
    const test = { NODE_ENV: "production", MONGODB_DB: "bytereel_test", BETTER_AUTH_URL: "http://localhost:3238", E2E_FAKE_EMAIL: "1", EMAIL_OUTBOX_DIR: "runs/f35-work/outbox" } as NodeJS.ProcessEnv;
    expect(readEmailConfig(test, root).config.mode).toBe("outbox");
    expect(readEmailConfig({ ...test, MONGODB_DB: "bytereel" }, root).problems.join(" ")).toContain("only allowed with MONGODB_DB=bytereel_test");
    expect(readEmailConfig({ ...test, BETTER_AUTH_URL: "http://localhost:3000" }, root).config.mode).toBe("off");
    expect(readEmailConfig({ ...test, VERCEL: "1" }, root).config.mode).toBe("off");
    const real = readEmailConfig({ MONGODB_DB: "bytereel_test", NODE_ENV: "development", RESEND_API_KEY: "re_x", EMAIL_FROM: "a@b.co" }, root);
    expect(real.config.mode).toBe("off");
    expect(real.problems.join(" ")).toContain("The real Resend is never used");
  });
});

describe("sendEmail", () => {
  const message: EmailMessage = { to: "riya@example.com", subject: "S", text: "T", html: "<p>H</p>" };

  it("Resend: one POST to the documented URL with the key, the sender, the recipient, text and HTML", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Response.json({ id: "email_1" });
    }) as unknown as typeof fetch;
    await sendEmail({ mode: "resend", apiKey: "re_k", from: "X <a@b.co>" }, message, { fetch: fakeFetch });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(RESEND_URL);
    expect(RESEND_URL).toBe("https://api.resend.com/emails");
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer re_k");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ from: "X <a@b.co>", to: ["riya@example.com"], subject: "S", text: "T", html: "<p>H</p>" });
  });

  it("a refusal keeps only the status and Resend's error name (its message can quote an address)", async () => {
    const fakeFetch = (async () => Response.json({ name: "validation_error", message: "You can only send testing emails to your own email address (owner@example.com)." }, { status: 403 })) as unknown as typeof fetch;
    const error = await sendEmail({ mode: "resend", apiKey: "re_k", from: "a@b.co" }, message, { fetch: fakeFetch }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as Error).message).toBe("Email not sent (HTTP 403, validation_error).");
    expect((error as Error).message).not.toContain("@");
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(((await sendEmail({ mode: "resend", apiKey: "re_k", from: "a@b.co" }, message, { fetch: offline }).catch((e: unknown) => e)) as Error).message).toContain("network_error");
  });

  it("off → refused; the outbox writes .txt (To/From/Subject + text) and .html, nothing sent", async () => {
    await expect(sendEmail({ mode: "off" }, message)).rejects.toBeInstanceOf(EmailSendError);
    await withTempDir(async (dir) => {
      const outbox = path.join(dir, "outbox");
      await sendEmail({ mode: "outbox", dir: outbox, from: "X <a@b.co>" }, message, { now: new Date("2026-12-02T10:00:00Z") });
      const files = readdirSync(outbox).sort();
      expect(files).toHaveLength(2);
      expect(files[0]).toMatch(/^2026-12-02T10-00-00-000Z-[0-9a-f]{8}\.html$/);
      expect(readFileSync(path.join(outbox, files[1]!), "utf8")).toBe("To: riya@example.com\nFrom: X <a@b.co>\nSubject: S\nDate: Wed, 02 Dec 2026 10:00:00 GMT\n\nT");
      expect(readFileSync(path.join(outbox, files[0]!), "utf8")).toBe("<p>H</p>");
    });
  });
});
