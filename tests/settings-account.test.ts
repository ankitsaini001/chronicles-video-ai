import { approvePost, ProjectActionError, aiCostRangeOf, eraseAfterOf, monthOf, newDeletionLogId, OWNER_SCOPED_COLLECTIONS, UpdateMeBodySchema, API_RATE_LIMITS, AUTH_RATE_LIMITS } from "@bytereel/db";
import { R2ArtifactStore, UnsafeDeletePrefixError, userFolderPrefix } from "@bytereel/storage";
import { describe, expect, it } from "vitest";
import { DeleteAccountBodySchema, deleteAccountFingerprint } from "../apps/web/lib/account/delete-account-body";
import { eraseOrRecordFailure } from "../apps/web/lib/account/erase-safe";
import { ApiResult, handleApiRequest, requestFingerprint, type ApiDeps, type ApiEndpoint } from "../apps/web/lib/api/v1";
import type { SessionUser } from "../apps/web/lib/auth/session";
import { runDbCommand } from "../tools/cli/db";

// F33 Settings: B2 body, B3 body + fingerprint, the pipeline's extra headers, the erase helpers
// (months, cost ranges, log ids, the R2 prefix guard) and the two ops commands' input checks.
// The database work itself (transactions, erase) is tested end to end in tools/e2e/f33-settings.ts.

describe("B2 body (UpdateMeBodySchema)", () => {
  it("accepts name, defaultLanguage and defaultVoiceGender; trims the name", () => {
    const r = UpdateMeBodySchema.safeParse({ name: "  Priya  ", defaultLanguage: "en", defaultVoiceGender: "male" });
    expect(r.success && r.data).toEqual({ name: "Priya", defaultLanguage: "en", defaultVoiceGender: "male" });
  });

  it.each([
    [{}],
    [{ name: "" }],
    [{ name: "   " }],
    [{ name: "x".repeat(81) }],
    [{ defaultLanguage: "fr" }],
    [{ defaultVoiceGender: "robot" }],
    [{ timezone: "Asia/Kolkata" }],
    [{ name: "Priya", role: "admin" }],
    [{ name: 5 }],
  ])("refuses %j", (body) => {
    expect(UpdateMeBodySchema.safeParse(body).success).toBe(false);
  });

  it("an 80-character name is fine", () => {
    expect(UpdateMeBodySchema.safeParse({ name: "x".repeat(80) }).success).toBe(true);
  });
});

describe("B3 body and fingerprint", () => {
  it('needs a password and confirm exactly "DELETE"', () => {
    expect(DeleteAccountBodySchema.safeParse({ password: "pw-123456", confirm: "DELETE" }).success).toBe(true);
    for (const body of [{ password: "pw", confirm: "delete" }, { password: "", confirm: "DELETE" }, { confirm: "DELETE" }, { password: "pw", confirm: "DELETE", extra: 1 }]) {
      expect(DeleteAccountBodySchema.safeParse(body).success).toBe(false);
    }
  });

  it("the fingerprint never contains the password", () => {
    const a = requestFingerprint("DELETE", "/api/v1/me", deleteAccountFingerprint({ password: "one", confirm: "DELETE" }));
    const b = requestFingerprint("DELETE", "/api/v1/me", deleteAccountFingerprint({ password: "two", confirm: "DELETE" }));
    expect(a).toBe(b);
    expect(deleteAccountFingerprint({ password: "secret", confirm: "DELETE" })).toEqual({ confirm: "DELETE" });
  });

  it("rate limits: B2 30/min, B3 3/hour, A5 5 per 15 min", () => {
    expect(API_RATE_LIMITS.updateMePerUser).toMatchObject({ limit: 30, windowSeconds: 60 });
    expect(API_RATE_LIMITS.deleteAccountPerUser).toMatchObject({ limit: 3, windowSeconds: 3600 });
    expect(AUTH_RATE_LIMITS.changePasswordPerUser).toMatchObject({ limit: 5, windowSeconds: 900 });
  });
});

describe("the pipeline: ApiResult headers and fingerprintBody (F33)", () => {
  const user: SessionUser = { id: "67330c1a9f1e4b2a7c0d1e01", name: "P", email: "p@example.com", role: "creator", timezone: "Asia/Kolkata", defaultLanguage: "en", defaultVoiceGender: "female", createdAt: "2026-11-12T04:30:00.000Z" };
  const fingerprints: string[] = [];
  const deps: ApiDeps = {
    appOrigins: ["http://localhost:3230"],
    getUser: async () => user,
    hitRateLimit: async () => ({ allowed: true, count: 1, limit: 3, resetsAt: new Date(), retryAfterSeconds: 1 }),
    idempotency: {
      begin: async (_u, _k, fingerprint) => {
        fingerprints.push(fingerprint);
        return { kind: "new", recordId: "r", lockId: "l" };
      },
      finish: async () => true,
      release: async () => undefined,
    },
    logError: () => undefined,
  };
  const endpoint: ApiEndpoint<{ password: string; confirm: "DELETE" }> = {
    rateLimit: { name: "t", limit: 3, windowSeconds: 60 },
    body: DeleteAccountBodySchema,
    idempotent: true,
    fingerprintBody: deleteAccountFingerprint,
    handle: async () => new ApiResult(202, { ok: true }, [["Set-Cookie", "a=; Max-Age=0"], ["Set-Cookie", "b=; Max-Age=0"]]),
  };

  it("sends 202 with both Set-Cookie headers and fingerprints without the password", async () => {
    const request = (password: string) =>
      new Request("http://localhost:3230/api/v1/me", { method: "DELETE", headers: { origin: "http://localhost:3230", "content-type": "application/json", "idempotency-key": `key-${password}-123` }, body: JSON.stringify({ password, confirm: "DELETE" }) });
    const r = await handleApiRequest(request("first-pw"), endpoint, deps);
    expect(r.status).toBe(202);
    expect(r.headers.getSetCookie()).toEqual(["a=; Max-Age=0", "b=; Max-Age=0"]);
    await handleApiRequest(request("other-pw"), endpoint, deps);
    expect(fingerprints[0]).toBe(fingerprints[1]);
  });
});

describe("erase helpers", () => {
  it("30 days after the request", () => {
    expect(eraseAfterOf(new Date("2026-11-29T10:00:00Z")).toISOString()).toBe("2026-12-29T10:00:00.000Z");
  });

  it("months in India time", () => {
    expect(monthOf(new Date("2026-11-30T18:45:00Z"))).toBe("2026-12");
    expect(monthOf(new Date("2026-11-30T18:00:00Z"))).toBe("2026-11");
  });

  it("cost ranges, never exact", () => {
    expect([0, 99.9, 100, 199, 200, 499, 500, 10_000].map(aiCostRangeOf)).toEqual(["₹0-100", "₹0-100", "₹100-200", "₹100-200", "₹200-500", "₹200-500", "₹500+", "₹500+"]);
  });

  it("log ids: acct_ + 8 random characters, not an ObjectId", () => {
    const ids = new Set(Array.from({ length: 200 }, newDeletionLogId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^acct_[a-z2-9]{8}$/);
  });

  it("every owner-scoped collection of DATABASE.md §6.7 is erased", () => {
    for (const name of ["projects", "planVersions", "revisions", "storyboardApprovals", "jobs", "speechArtifacts", "renders", "captionOverrides", "posts", "publishAttempts", "notifications", "idempotencyKeys", "usageCounters", "instagramConnections"]) {
      expect(OWNER_SCOPED_COLLECTIONS).toContain(name);
    }
  });
});

describe("R2 delete guard: only exactly users/<24 hex>/", () => {
  it("builds the folder of one user", () => {
    expect(userFolderPrefix("67330c1a9f1e4b2a7c0d1e01")).toBe("users/67330c1a9f1e4b2a7c0d1e01/");
  });

  it.each(["", "*", "/", "users", "users/", "../x", "67330C1A9F1E4B2A7C0D1E01", "67330c1a9f1e4b2a7c0d1e0", "67330c1a9f1e4b2a7c0d1e01/..", "67330c1a9f1e4b2a7c0d1e01/projects"])("refuses %j", (id) => {
    expect(() => userFolderPrefix(id)).toThrow(UnsafeDeletePrefixError);
  });
});

describe("npm run db -- restore-account / erase-account-now (input checks, no database)", () => {
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const code = await runDbCommand(argv, (l) => out.push(...l), {});
    return { code, text: out.join("\n") };
  };

  it.each([
    [["restore-account"], "needs exactly one email"],
    [["erase-account-now", "a@example.com", "b@example.com"], "needs exactly one email"],
    [["restore-account", "priya@"], "doesn't look like an email"],
    [["restore-account", "a@example.com", "--force"], "Unknown option"],
    [["delete-account"], "needs exactly one email"],
    [["delete-account", "priya@"], "doesn't look like an email"],
  ])("explains bad input %j", async (argv, expected) => {
    const r = await run(argv);
    expect(r.code).toBe(2);
    expect(r.text).toContain(expected);
  });

  it("a good command without database settings sends nothing", async () => {
    const r = await run(["restore-account", "A@Example.com"]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("nothing was sent to MongoDB");
  });
});

describe("SHOULD 1: deleteUserFolder with a fake R2 client", () => {
  const OWNER = "67330c1a9f1e4b2a7c0d1e01";
  const store = (keys: string[]) => {
    const deleted: string[] = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: { Key?: string } }) => {
        if (command.constructor.name === "ListObjectsV2Command") return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false };
        if (command.constructor.name === "DeleteObjectCommand") return void deleted.push(command.input.Key!);
        throw new Error(`unexpected ${command.constructor.name}`);
      },
    };
    return { store: new R2ArtifactStore({ bucket: "test", client: client as never }), deleted };
  };

  it("the folder's own zero-byte marker users/<id>/ is inside the folder and is deleted with it", async () => {
    const keys = [`users/${OWNER}/`, `users/${OWNER}/projects/x/renders/y/qa.json`];
    const { store: s3, deleted } = store(keys);
    expect(await s3.deleteUserFolder(OWNER)).toBe(2);
    expect(deleted).toEqual(keys);
  });

  it("a listed key outside the folder → refused before anything of that page is deleted", async () => {
    const { store: s3, deleted } = store([`users/${OWNER}/a.json`, "users/someoneelse/b.json"]);
    await expect(s3.deleteUserFolder(OWNER)).rejects.toBeInstanceOf(UnsafeDeletePrefixError);
    expect(deleted).toEqual([]);
  });
});

describe("SHOULD 1: one failing erase doesn't stop the others", () => {
  it("a failure is recorded and counted as failed; the next account is still erased", async () => {
    const recorded: string[] = [];
    const logs: string[] = [];
    const erase = async (id: string) => {
      if (id === "bad") throw new TypeError("R2 down for someone@example.com");
      return { outcome: "erased" as const, filesDeleted: 3 };
    };
    const results = [];
    for (const id of ["bad", "good"]) results.push(await eraseOrRecordFailure(id, { erase, recordFailure: async (rid) => void recorded.push(rid), log: (m) => logs.push(m) }));
    expect(results).toEqual([{ outcome: "failed", filesDeleted: 0 }, { outcome: "erased", filesDeleted: 3 }]);
    expect(recorded).toEqual(["bad"]);
    expect(logs.join(" ")).toContain("TypeError");
    expect(logs.join(" ")).not.toContain("@example.com");
  });

  it("even when recording the failure fails, it never throws", async () => {
    const r = await eraseOrRecordFailure("x", { erase: async () => Promise.reject(new Error("a")), recordFailure: async () => Promise.reject(new Error("b")), log: () => undefined });
    expect(r.outcome).toBe("failed");
  });
});

describe("H2 refuses a user who is no longer active (F33 code review)", () => {
  it.each(["deleting", "suspended", null])("user %s → 409 INVALID_STATE not_active, nothing else read or written", async (status) => {
    const used: string[] = [];
    const collection = (name: string) => ({
      updateOne: async () => {
        used.push(`${name}.updateOne`);
        return { matchedCount: status === "active" ? 1 : 0 };
      },
      findOne: async () => {
        used.push(`${name}.findOne`);
        return null;
      },
    });
    const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: async () => undefined };
    const db = { client: { startSession: () => session }, collection } as never;
    const body = { mode: "now", renderId: "67330c1a9f1e4b2a7c0d1e02", mp4Sha256: `sha256:${"d".repeat(64)}`, connectionId: "67330c1a9f1e4b2a7c0d1e03", caption: "Hi", expectedStateVersion: 1 } as never;
    const error = await approvePost(db, { ownerId: "67330c1a9f1e4b2a7c0d1e01", projectId: "67330c1a9f1e4b2a7c0d1e04", body, respond: () => ({ status: 202, body: {} }) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectActionError);
    expect(error).toMatchObject({ code: "INVALID_STATE", message: "Your account isn't active, so nothing can be posted.", details: { reason: "not_active" } });
    // The claim is a conditional WRITE on the user (so it conflicts with B3's status change): only active matches.
    expect(used).toEqual(["user.updateOne"]);
  });
});
