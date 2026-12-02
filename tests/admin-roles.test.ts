import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  ACCOUNT_MESSAGES,
  AccountDeletionError,
  AccountStateChangedError,
  ADMIN_MESSAGES,
  AdminActionError,
  API_RATE_LIMITS,
  costPerUser,
  costSummary,
  isLastActiveAdmin,
  isStaffRole,
  requestAccountDeletion,
  restoreAccount,
  setUserRole,
  setUserStatus,
  toUserRole,
  USER_COST_ROWS_MAX,
} from "@bytereel/db";
import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { SetRoleBodySchema } from "../apps/web/lib/admin/api";
import { handleApiRequest, roleAllows, type ApiDeps, type ApiEndpoint } from "../apps/web/lib/api/v1";
import { toSessionUser, type SessionUser } from "../apps/web/lib/auth/session";

// F34 round 2 (founder 2026-12-02): the Manager role, I16 change a role (admins only), the staff rules on
// I6, and the review fixes N2 (restore clears the lock; "changed" instead of a 500), S3 (per-video cost keeps
// the unpriced calls), N3 (cost per user "Top 200 users") and N6 (every admin route sets its access check).
// The database is a small hand-made fake (like tests/settings-account.test.ts): the real transactions are
// checked end to end in tools/e2e/f34-admin.ts on bytereel_test.

const ADMIN_ID = "67330c1a9f1e4b2a7c0d1e01";
const TARGET_ID = "67330c1a9f1e4b2a7c0d1e02";

type UserDoc = { _id: ObjectId; name: string; email: string; role?: string; status: string; lockedUntil?: Date | null; failedLoginCount?: number; createdAt: Date };
type Filter = Record<string, unknown>;

function matches(doc: Record<string, unknown>, filter: Filter): boolean {
  return Object.entries(filter).every(([key, want]) => {
    const have = doc[key];
    if (key === "_id") return (have as ObjectId).equals(want as ObjectId);
    if (want !== null && typeof want === "object" && "$nin" in want) return !(want.$nin as unknown[]).includes(have);
    if (want === null) return have === null || have === undefined;
    return have === want;
  });
}

/** A fake database with the `user` collection, the audit log and an optional deletion request. */
function fakeDb(target: Partial<UserDoc>, options: { request?: () => Record<string, unknown> | null } = {}) {
  const users: UserDoc[] = [
    { _id: new ObjectId(ADMIN_ID), name: "Founder", email: "founder@example.com", role: "admin", status: "active", createdAt: new Date("2026-11-01T00:00:00Z") },
    { _id: new ObjectId(TARGET_ID), name: "Riya", email: "riya@example.com", status: "active", createdAt: new Date("2026-11-02T00:00:00Z"), ...target },
  ];
  const audits: Record<string, unknown>[] = [];
  const writes: string[] = [];
  const empty = { aggregate: () => ({ toArray: async () => [] }), find: () => ({ toArray: async () => [] }) };
  const collection = (name: string) => {
    if (name === "user") {
      return {
        ...empty,
        findOne: async (filter: Filter) => users.find((u) => matches(u, filter)) ?? null,
        updateOne: async (filter: Filter, update: { $set: Record<string, unknown> }) => {
          writes.push(`user.updateOne ${JSON.stringify(Object.keys(filter))}`);
          const doc = users.find((u) => matches(u, filter));
          if (!doc) return { matchedCount: 0, modifiedCount: 0 };
          Object.assign(doc, update.$set);
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    }
    if (name === "auditLogs") return { insertOne: async (doc: Record<string, unknown>) => void audits.push(doc) };
    if (name === "deletionRequests") {
      return {
        findOne: async () => ({ _id: new ObjectId(), ownerId: new ObjectId(TARGET_ID), kind: "account", status: "pending", requestedAt: new Date(), eraseAfter: new Date(Date.now() + 10 * 86_400_000) }),
        findOneAndUpdate: async () => (options.request ? options.request() : null),
      };
    }
    return empty;
  };
  const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: async () => undefined };
  return { db: { client: { startSession: () => session }, collection } as never, users, audits, writes, target: users[1]! };
}

const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(() => null).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AdminActionError);
  const e = error as AdminActionError;
  return { code: e.code, reason: (e.details as { reason?: string } | undefined)?.reason, message: e.message };
};

describe("roles", () => {
  it("creator | manager | admin; anything else reads as creator; staff = manager or admin", () => {
    expect([toUserRole("admin"), toUserRole("manager"), toUserRole("creator"), toUserRole(undefined), toUserRole("superuser")]).toEqual(["admin", "manager", "creator", "creator", "creator"]);
    expect([isStaffRole("admin"), isStaffRole("manager"), isStaffRole("creator")]).toEqual([true, true, false]);
  });

  it("the session keeps a manager a manager (read fresh on every request)", () => {
    const u = { id: ADMIN_ID, name: "M", email: "m@example.com", status: "active", role: "manager" };
    expect(toSessionUser({ user: u })?.role).toBe("manager");
    expect(toSessionUser({ user: { ...u, role: "owner" } })?.role).toBe("creator");
  });

  it("I16 body: role creator | manager | admin, nothing else", () => {
    for (const role of ["creator", "manager", "admin"]) expect(SetRoleBodySchema.safeParse({ role }).success).toBe(true);
    expect(SetRoleBodySchema.safeParse({ role: "owner" }).success).toBe(false);
    expect(SetRoleBodySchema.safeParse({}).success).toBe(false);
    expect(SetRoleBodySchema.safeParse({ role: "manager", status: "active" }).success).toBe(false);
  });
});

describe("access check in the shared pipeline (staff and admin-only endpoints)", () => {
  const sessionUser = (role: SessionUser["role"]): SessionUser => ({ id: ADMIN_ID, name: "P", email: "p@example.com", role, timezone: "Asia/Kolkata", defaultLanguage: "en", defaultVoiceGender: "female", createdAt: "2026-11-12T04:30:00.000Z" });
  const hits: string[] = [];
  const deps = (role: SessionUser["role"]): ApiDeps => ({
    appOrigins: ["http://localhost:3230"],
    getUser: async () => sessionUser(role),
    hitRateLimit: async (rule) => {
      hits.push(rule.name);
      return { allowed: true, count: 1, limit: rule.limit, resetsAt: new Date(), retryAfterSeconds: 1 };
    },
    logError: () => undefined,
  });
  const staff: ApiEndpoint = { access: "staff", rateLimit: API_RATE_LIMITS.adminPerUser, handle: async () => ({ ok: true }) };
  const adminOnly: ApiEndpoint = { access: "admin", rateLimit: API_RATE_LIMITS.adminPerUser, handle: async () => ({ ok: true }) };
  const get = () => new Request("http://localhost:3230/api/v1/admin/users");

  it("a manager uses the staff endpoints, with the same admin counter", async () => {
    hits.length = 0;
    expect((await handleApiRequest(get(), staff, deps("manager"))).status).toBe(200);
    expect(hits).toEqual(["admin"]);
  });

  it("a manager on I16 → 403 FORBIDDEN admin_only 'Only an admin can do this.', before the rate limit counts", async () => {
    hits.length = 0;
    const res = await handleApiRequest(get(), adminOnly, deps("manager"));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ code: "FORBIDDEN", message: "Only an admin can do this.", details: { reason: "admin_only" } });
    expect(hits).toEqual([]);
  });

  it("a creator → 403 admin_only on both; an admin → 200 on both", async () => {
    for (const endpoint of [staff, adminOnly]) {
      const res = await handleApiRequest(get(), endpoint, deps("creator"));
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatchObject({ message: "You don't have access to this page.", details: { reason: "admin_only" } });
      expect((await handleApiRequest(get(), endpoint, deps("admin"))).status).toBe(200);
    }
    expect([roleAllows(undefined, "creator"), roleAllows("staff", "manager"), roleAllows("admin", "manager")]).toEqual([true, true, false]);
  });

  it("N6: every route file under app/api/v1/admin sets its access check (staff, or admin for the role change)", () => {
    const root = path.join(import.meta.dirname, "..", "apps", "web", "app", "api", "v1", "admin");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith("route.ts")).map((f) => path.join(root, f));
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const routes = text.split("apiRoute(").length - 1;
      const checks = text.match(/^\s+access: "(staff|admin)",$/gm)?.length ?? 0;
      expect({ file: path.relative(root, file), routes: routes > 0, checks }).toEqual({ file: path.relative(root, file), routes: true, checks: routes });
      expect(text).not.toMatch(/\badmin: true\b/);
    }
    expect(readFileSync(path.join(root, "users", "[userId]", "role", "route.ts"), "utf8")).toContain('access: "admin"');
  });
});

describe("I16 change a role", () => {
  it("promote a creator to manager: one conditional write (role as read + status active) and audit user.role_changed { from, to }, no email", async () => {
    const f = fakeDb({});
    const out = await setUserRole(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, role: "manager", now: new Date("2026-12-02T10:00:00Z") });
    expect(out.change).toBe("changed");
    expect(out.user.role).toBe("manager");
    expect(f.target.role).toBe("manager");
    expect(f.writes).toEqual(['user.updateOne ["_id","role","status"]']);
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]).toMatchObject({ action: "user.role_changed", subject: { type: "user" }, data: { from: "creator", to: "manager" } });
    expect((f.audits[0]!.actorId as ObjectId).toHexString()).toBe(ADMIN_ID);
    expect(JSON.stringify(f.audits[0])).not.toContain("@example.com");
  });

  it("manager → admin, and an admin back to creator (demote: no status condition)", async () => {
    const f = fakeDb({ role: "manager" });
    await setUserRole(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, role: "admin" });
    expect(f.audits[0]).toMatchObject({ data: { from: "manager", to: "admin" } });
    await setUserRole(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, role: "creator" });
    expect(f.target.role).toBe("creator");
    expect(f.writes[1]).toBe('user.updateOne ["_id","role"]');
    expect(f.audits[1]).toMatchObject({ data: { from: "admin", to: "creator" } });
  });

  it("the same role → unchanged, nothing written, no audit", async () => {
    const f = fakeDb({ role: "manager" });
    const out = await setUserRole(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, role: "manager" });
    expect(out.change).toBe("unchanged");
    expect(f.writes).toEqual([]);
    expect(f.audits).toEqual([]);
    // A missing role is a creator: "creator" is unchanged too.
    const g = fakeDb({});
    expect((await setUserRole(g.db, { adminId: ADMIN_ID, userId: TARGET_ID, role: "creator" })).change).toBe("unchanged");
  });

  it("your own role → 409 self, nothing written", async () => {
    const f = fakeDb({});
    expect(await refusal(setUserRole(f.db, { adminId: ADMIN_ID, userId: ADMIN_ID, role: "creator" }))).toEqual({ code: "INVALID_STATE", reason: "self", message: "You can't change your own role." });
    expect(f.writes).toEqual([]);
  });

  it.each(["suspended", "deleting"])("promoting a %s account → 409 not_active; making a %s manager a creator works", async (status) => {
    const f = fakeDb({ status });
    expect(await refusal(setUserRole(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, role: "admin" }))).toEqual({ code: "INVALID_STATE", reason: "not_active", message: "Only an active account can be made a manager or admin." });
    expect(f.audits).toEqual([]);
    const g = fakeDb({ status, role: "manager" });
    expect((await setUserRole(g.db, { adminId: ADMIN_ID, userId: TARGET_ID, role: "creator" })).change).toBe("changed");
  });

  it("missing user or a bad id → 404", async () => {
    const f = fakeDb({});
    expect((await refusal(setUserRole(f.db, { adminId: ADMIN_ID, userId: new ObjectId().toHexString(), role: "manager" }))).code).toBe("NOT_FOUND");
    expect((await refusal(setUserRole(f.db, { adminId: ADMIN_ID, userId: "zzz", role: "manager" }))).code).toBe("NOT_FOUND");
  });
});

describe("I6 only on creator accounts (staff: 'Change their role to Creator first.')", () => {
  it.each([
    ["manager", "active", "suspended"],
    ["admin", "active", "suspended"],
    ["manager", "suspended", "active"],
    ["admin", "deleting", "active"],
  ] as const)("a %s (%s) → 409 staff on %s, nothing written", async (role, status, to) => {
    const f = fakeDb({ role, status });
    expect(await refusal(setUserStatus(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, status: to, reason: "x" }))).toEqual({ code: "INVALID_STATE", reason: "staff", message: ADMIN_MESSAGES.STAFF });
    expect(f.writes).toEqual([]);
    expect(ADMIN_MESSAGES.STAFF).toContain("Change their role to Creator first.");
  });
});

describe("I6 restore via admin (review N2)", () => {
  const request = () => ({ _id: new ObjectId(), status: "cancelled" });

  it("clears the login lock too", async () => {
    const f = fakeDb({ status: "deleting", lockedUntil: new Date(Date.now() + 600_000), failedLoginCount: 9 }, { request });
    const out = await setUserStatus(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, status: "active" });
    expect(out.change).toBe("restored");
    expect(f.target).toMatchObject({ status: "active", lockedUntil: null, failedLoginCount: 0 });
    expect(f.audits[0]).toMatchObject({ action: "account.restored", data: { via: "admin" } });
  });

  it("the request changed meanwhile (restore returns false) → 409 changed, not erase_due", async () => {
    const f = fakeDb({ status: "deleting" }, { request: () => null });
    expect(await refusal(setUserStatus(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, status: "active" }))).toEqual({ code: "INVALID_STATE", reason: "changed", message: ADMIN_MESSAGES.CHANGED });
  });

  it("restoreAccount throws AccountStateChangedError when the user is no longer deleting", async () => {
    let f: ReturnType<typeof fakeDb>;
    f = fakeDb({ status: "deleting" }, {
      request: () => {
        f.target.status = "active";
        return request();
      },
    });
    await expect(restoreAccount(f.db, { requestId: new ObjectId(), ownerId: new ObjectId(TARGET_ID), via: "admin" })).rejects.toBeInstanceOf(AccountStateChangedError);
  });

  it("the user changed meanwhile (restore throws AccountStateChangedError) → 409 changed, not a 500", async () => {
    let f: ReturnType<typeof fakeDb>;
    f = fakeDb({ status: "deleting" }, {
      request: () => {
        f.target.status = "active"; // someone else restored it a moment earlier
        return request();
      },
    });
    expect(await refusal(setUserStatus(f.db, { adminId: ADMIN_ID, userId: TARGET_ID, status: "active" }))).toMatchObject({ code: "INVALID_STATE", reason: "changed" });
  });
});

describe("B3: the last active admin can't close their account (round 2 review SHOULD 1)", () => {
  type Person = { _id: ObjectId; role?: string; status: string };
  const me = new ObjectId(ADMIN_ID);
  /** A fake database for B3's transaction: the users, plus empty posts / jobs / sessions. */
  function deletionDb(people: Person[]) {
    const writes: string[] = [];
    const collection = (name: string) => ({
      findOne: async (filter: { _id?: ObjectId }) => (name === "user" ? (people.find((p) => filter._id && p._id.equals(filter._id)) ?? null) : null),
      countDocuments: async (filter: { _id: { $ne: ObjectId }; role: string; status: string }) =>
        people.filter((p) => !p._id.equals(filter._id.$ne) && p.role === filter.role && p.status === filter.status).length,
      updateOne: async (filter: { _id: ObjectId; status: string }, update: { $set: Record<string, unknown> }) => {
        writes.push(`${name}.updateOne`);
        const p = people.find((x) => x._id.equals(filter._id) && x.status === filter.status);
        if (!p) return { modifiedCount: 0 };
        Object.assign(p, update.$set);
        return { modifiedCount: 1 };
      },
      find: () => ({ toArray: async () => [] }),
      deleteMany: async () => void writes.push(`${name}.deleteMany`),
      updateMany: async () => void writes.push(`${name}.updateMany`),
      insertOne: async () => void writes.push(`${name}.insertOne`),
    });
    const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: async () => undefined };
    return { db: { client: { startSession: () => session }, collection } as never, writes, people };
  }

  it("the only admin → AccountDeletionError LAST_ADMIN 'You're the only admin. Make someone else an admin first.', nothing written", async () => {
    const f = deletionDb([{ _id: me, role: "admin", status: "active" }, { _id: new ObjectId(), role: "manager", status: "active" }]);
    const error = await requestAccountDeletion(f.db, { ownerId: ADMIN_ID }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountDeletionError);
    expect(error).toMatchObject({ code: "LAST_ADMIN", message: "You're the only admin. Make someone else an admin first." });
    expect(ACCOUNT_MESSAGES.LAST_ADMIN).toBe("You're the only admin. Make someone else an admin first.");
    expect(f.writes).toEqual([]);
    expect(f.people[0]!.status).toBe("active");
  });

  it("another admin who isn't active doesn't count", async () => {
    const f = deletionDb([{ _id: me, role: "admin", status: "active" }, { _id: new ObjectId(), role: "admin", status: "suspended" }, { _id: new ObjectId(), role: "admin", status: "deleting" }]);
    expect(await requestAccountDeletion(f.db, { ownerId: ADMIN_ID }).catch((e: unknown) => (e as AccountDeletionError).code)).toBe("LAST_ADMIN");
  });

  it("with a second active admin it's allowed (deleting, the 30-day request)", async () => {
    const f = deletionDb([{ _id: me, role: "admin", status: "active" }, { _id: new ObjectId(), role: "admin", status: "active" }]);
    const out = await requestAccountDeletion(f.db, { ownerId: ADMIN_ID });
    expect(out.answer.status).toBe("pending");
    expect(f.people[0]!.status).toBe("deleting");
    expect(f.writes).toContain("deletionRequests.insertOne");
  });

  it("the ops command may close the last admin (allowLastAdmin; it prints a warning); creators and managers are never 'the last admin'", async () => {
    const f = deletionDb([{ _id: me, role: "admin", status: "active" }]);
    expect((await requestAccountDeletion(f.db, { ownerId: ADMIN_ID, via: "ops_cli", allowLastAdmin: true })).answer.status).toBe("pending");
    const g = deletionDb([{ _id: me, role: "manager", status: "active" }]);
    expect(await isLastActiveAdmin(g.db, { _id: me, role: "manager" })).toBe(false);
    expect((await requestAccountDeletion(g.db, { ownerId: ADMIN_ID })).answer.status).toBe("pending");
  });
});

describe("API costs: per video keeps the unpriced calls (S3); top 200 users (N3)", () => {
  const owner = new ObjectId(TARGET_ID);
  const group = (ownerId: ObjectId, model: string, promptTokens: number) => ({
    _id: { ownerId, provider: "gemini", operation: "plan", model, day: "2026-11-10" },
    calls: 1,
    failedCalls: 0,
    promptTokens,
    outputTokens: 0,
    characters: 0,
    renderSeconds: 0,
    estCostInr: 0,
  });
  const costsDb = (groups: unknown[], videos: unknown[], users: unknown[] = []) =>
    ({
      collection: (name: string) => ({
        aggregate: () => ({ toArray: async () => (name === "providerUsage" ? groups : name === "renders" ? videos : []) }),
        find: () => ({ toArray: async () => (name === "user" ? users : []) }),
      }),
    }) as never;
  const now = new Date("2026-12-02T10:00:00Z");

  it("the total's 'price unknown' calls come with the per-video cost", async () => {
    const db = costsDb([group(owner, "gemini-3.6-flash", 1_000_000), group(owner, "gemini-unknown-9", 500)], [{ _id: owner, n: 2 }], [{ _id: owner, name: "Riya", email: "riya@example.com" }]);
    const summary = await costSummary(db, "2026-11", now);
    expect(summary.totals.unpricedCalls).toBe(1);
    expect(summary.totals.perVideo).toMatchObject({ unpricedCalls: 1 });
    expect(summary.totals.perVideo!.onPaidPlansInr).toBeCloseTo(summary.totals.onPaidPlansInr / 2, 2);
    const perUser = await costPerUser(db, "2026-11", now);
    expect(perUser.items[0]!.perVideo).toMatchObject({ unpricedCalls: 1 });
    expect(perUser.truncated).toBe(false);
  });

  it(`more than ${USER_COST_ROWS_MAX} users → the biggest ${USER_COST_ROWS_MAX} and truncated: true`, async () => {
    const owners = Array.from({ length: USER_COST_ROWS_MAX + 1 }, () => new ObjectId());
    const db = costsDb(
      owners.map((o, i) => group(o, "gemini-3.6-flash", (i + 1) * 1000)),
      [],
      owners.map((o, i) => ({ _id: o, name: `U${i}`, email: `u${i}@example.com` })),
    );
    const out = await costPerUser(db, "2026-11", now);
    expect(out.items).toHaveLength(USER_COST_ROWS_MAX);
    expect(out.truncated).toBe(true);
    expect(out.items.some((row) => row.email === "u0@example.com")).toBe(false); // the smallest is left out
  });
});
