import {
  AdminActionError,
  API_RATE_LIMITS,
  daysLeftUntil,
  geminiPriceAt,
  InvalidAdminCursorError,
  istDayStart,
  istMonthRange,
  paidPlanCostInr,
  parseCostPeriod,
  PRICE_LIST_SUMMARY,
  USD_TO_INR,
} from "@bytereel/db";
import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { decodeAdminCursor, encodeAdminCursor } from "../packages/db/src/admin-common";
import { AddInviteBodySchema, adminPageQuery, callLogQuery, SetStatusBodySchema, toAdminProblem, usersQuery } from "../apps/web/lib/admin/api";
import { ApiProblem, handleApiRequest, type ApiDeps, type ApiEndpoint } from "../apps/web/lib/api/v1";
import { AUTH_MESSAGES } from "../apps/web/lib/auth/messages";
import type { SessionUser } from "../apps/web/lib/auth/session";
import { SITE } from "../apps/web/lib/site";
import { runDbCommand } from "../tools/cli/db";

// F34 Admin: the admin-only pipeline check, the price list ("on paid plans"), the cost periods (India
// time), list paging, the request checks and the make-admin command's input checks. The database work
// (transactions, totals that match seeded rows) is tested end to end in tools/e2e/f34-admin.ts.

const user = (role: "creator" | "manager" | "admin"): SessionUser => ({ id: "67330c1a9f1e4b2a7c0d1e01", name: "P", email: "p@example.com", role, timezone: "Asia/Kolkata", defaultLanguage: "en", defaultVoiceGender: "female", createdAt: "2026-11-12T04:30:00.000Z" });

describe("admin-only endpoints (the shared pipeline)", () => {
  const hits: string[] = [];
  const deps = (role: "creator" | "manager" | "admin" | null): ApiDeps => ({
    appOrigins: ["http://localhost:3230"],
    getUser: async () => (role ? user(role) : null),
    hitRateLimit: async (rule) => {
      hits.push(rule.name);
      return { allowed: true, count: 1, limit: rule.limit, resetsAt: new Date(), retryAfterSeconds: 1 };
    },
    logError: () => undefined,
  });
  const endpoint: ApiEndpoint = { access: "staff", rateLimit: API_RATE_LIMITS.adminPerUser, handle: async () => ({ ok: true }) };
  const get = () => new Request("http://localhost:3230/api/v1/admin/users");

  it("a creator gets 403 FORBIDDEN admin_only, before the rate limit counts", async () => {
    hits.length = 0;
    const res = await handleApiRequest(get(), endpoint, deps("creator"));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatchObject({ code: "FORBIDDEN", message: "You don't have access to this page.", details: { reason: "admin_only" } });
    expect(hits).toEqual([]);
  });

  it("signed out → 401; an admin → 200 with the admin rate limit (120 per minute)", async () => {
    expect((await handleApiRequest(get(), endpoint, deps(null))).status).toBe(401);
    hits.length = 0;
    expect((await handleApiRequest(get(), endpoint, deps("admin"))).status).toBe(200);
    expect(hits).toEqual(["admin"]);
    expect(API_RATE_LIMITS.adminPerUser).toMatchObject({ limit: 120, windowSeconds: 60 });
  });

  it("a write without the app's Origin is refused before the admin check", async () => {
    const res = await handleApiRequest(new Request("http://localhost:3230/api/v1/admin/allowlist", { method: "POST" }), endpoint, deps("admin"));
    expect(res.status).toBe(403);
    expect((await res.json()).error.details.reason).toBe("origin_mismatch");
  });
});

describe("price list (on paid plans)", () => {
  const dec = new Date("2026-12-02T10:00:00Z");
  const jan = new Date("2027-01-02T10:00:00Z");

  it("Gemini 3.6 Flash: $0.75 / $3.75 per 1M tokens in 2026, $1.50 / $7.50 from 1 Jan 2027", () => {
    expect(geminiPriceAt("gemini-3.6-flash", dec)).toEqual({ from: null, inputUsdPerMillion: 0.75, outputUsdPerMillion: 3.75 });
    expect(geminiPriceAt("gemini-3.6-flash", jan)).toMatchObject({ inputUsdPerMillion: 1.5, outputUsdPerMillion: 7.5 });
    const cost = paidPlanCostInr({ provider: "gemini", model: "gemini-3.6-flash", units: { promptTokens: 1_000_000, outputTokens: 1_000_000 }, at: dec });
    expect(cost).toBeCloseTo(4.5 * USD_TO_INR, 6);
  });

  it("Gemini 3.1 Flash-Lite: $0.25 / $1.50", () => {
    expect(paidPlanCostInr({ provider: "gemini", model: "gemini-3.1-flash-lite", units: { promptTokens: 2_000_000, outputTokens: 0 }, at: jan })).toBeCloseTo(0.5 * USD_TO_INR, 6);
  });

  it("ElevenLabs Starter: $6 for 30,000 characters (Multilingual v2, 1 credit per character)", () => {
    expect(paidPlanCostInr({ provider: "elevenlabs", model: "eleven_multilingual_v2", units: { characters: 1000 }, at: dec })).toBeCloseTo(0.2 * USD_TO_INR, 6);
    expect(PRICE_LIST_SUMMARY.elevenLabsPlan).toBe("Starter");
  });

  it("an unknown model is 'price unknown' (null), never ₹0; Meta and rendering are ₹0", () => {
    expect(paidPlanCostInr({ provider: "gemini", model: "gemini-9-ultra", units: { promptTokens: 10 }, at: dec })).toBeNull();
    expect(paidPlanCostInr({ provider: "elevenlabs", model: "eleven_v9", units: { characters: 10 }, at: dec })).toBeNull();
    expect(paidPlanCostInr({ provider: "meta", model: "graph", units: {}, at: dec })).toBe(0);
    expect(paidPlanCostInr({ provider: "vercel-sandbox", model: "x", units: { renderSeconds: 60 }, at: dec })).toBe(0);
  });
});

describe("cost periods (India time)", () => {
  const now = new Date("2026-12-02T20:00:00Z"); // 3 Dec 01:30 IST

  it("today starts at midnight IST", () => {
    const p = parseCostPeriod("today", now);
    expect(p.from.toISOString()).toBe("2026-12-02T18:30:00.000Z");
    expect(p.to).toEqual(now);
    expect(istDayStart(now).toISOString()).toBe("2026-12-02T18:30:00.000Z");
  });

  it("month (the default) is the IST calendar month; YYYY-MM too; 30d is the last 30 days", () => {
    const m = parseCostPeriod(null, now);
    expect([m.key, m.from.toISOString(), m.to.toISOString()]).toEqual(["month", "2026-11-30T18:30:00.000Z", "2026-12-31T18:30:00.000Z"]);
    expect(m.label).toBe("This month (Dec 2026)");
    const nov = parseCostPeriod("2026-11", now);
    expect([nov.from.toISOString(), nov.to.toISOString(), nov.label]).toEqual(["2026-10-31T18:30:00.000Z", "2026-11-30T18:30:00.000Z", "Nov 2026"]);
    expect(parseCostPeriod("30d", now).from.toISOString()).toBe("2026-11-02T20:00:00.000Z");
    expect(istMonthRange("2026-12").to.toISOString()).toBe("2026-12-31T18:30:00.000Z");
  });

  it.each(["week", "2027-01", "2025-12", "2026-13", "2026-1", ""])("refuses %j", (bad) => {
    expect(() => parseCostPeriod(bad, now)).toThrow(AdminActionError);
  });
});

describe("list cursors", () => {
  const at = new Date("2026-12-01T10:00:00.000Z");
  const id = new ObjectId("67330c1a9f1e4b2a7c0d1e01");

  it("round-trips for the same list and filter", () => {
    const c = encodeAdminCursor("users", "a|active", at, id);
    expect(decodeAdminCursor(c, "users", "a|active")).toEqual({ at, id });
  });

  it("refuses another list, another filter, or a tampered cursor", () => {
    const c = encodeAdminCursor("users", "", at, id);
    expect(() => decodeAdminCursor(c, "allowlist", "")).toThrow(InvalidAdminCursorError);
    expect(() => decodeAdminCursor(c, "users", "x")).toThrow(InvalidAdminCursorError);
    expect(() => decodeAdminCursor("not*base64", "users", "")).toThrow(InvalidAdminCursorError);
    expect(() => decodeAdminCursor(Buffer.from('{"k":"users"}').toString("base64url"), "users", "")).toThrow(InvalidAdminCursorError);
  });
});

describe("admin request checks", () => {
  const url = (q: string) => new URL(`http://localhost/api/v1/admin/users?${q}`);
  const issueOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error instanceof ApiProblem ? (error.details?.issues as { path: string }[])[0]?.path : "not ApiProblem";
    }
    return null;
  };

  it("limit 1–100, default 50", () => {
    expect(adminPageQuery(url("")).limit).toBe(50);
    expect(adminPageQuery(url("limit=100")).limit).toBe(100);
    expect(issueOf(() => adminPageQuery(url("limit=101")))).toBe("limit");
    expect(issueOf(() => adminPageQuery(url("limit=0")))).toBe("limit");
    expect(issueOf(() => adminPageQuery(url("limit=1&limit=2")))).toBe("limit");
  });

  it("users: status must be active, suspended or deleting", () => {
    expect(usersQuery(url("status=suspended&q=An")).status).toBe("suspended");
    expect(issueOf(() => usersQuery(url("status=banned")))).toBe("status");
  });

  it("call log: provider is required and must be a known service", () => {
    expect(callLogQuery(url("provider=gemini&period=today")).provider).toBe("gemini");
    expect(issueOf(() => callLogQuery(url("")))).toBe("provider");
    expect(issueOf(() => callLogQuery(url("provider=openai")))).toBe("provider");
  });

  it("I2 body: email + optional note (≤ 200), nothing else", () => {
    expect(AddInviteBodySchema.safeParse({ email: "A@B.in", note: "Physics teacher" }).success).toBe(true);
    expect(AddInviteBodySchema.safeParse({ email: "a@b.in", note: "x".repeat(201) }).success).toBe(false);
    expect(AddInviteBodySchema.safeParse({ email: "a@b.in", invitedBy: "x" }).success).toBe(false);
  });

  it("I6 body: suspending needs a reason (1–200); reactivating doesn't", () => {
    expect(SetStatusBodySchema.safeParse({ status: "suspended", reason: "Spam" }).success).toBe(true);
    expect(SetStatusBodySchema.safeParse({ status: "suspended" }).success).toBe(false);
    expect(SetStatusBodySchema.safeParse({ status: "suspended", reason: "   " }).success).toBe(false);
    expect(SetStatusBodySchema.safeParse({ status: "suspended", reason: "x".repeat(201) }).success).toBe(false);
    expect(SetStatusBodySchema.safeParse({ status: "active" }).success).toBe(true);
    expect(SetStatusBodySchema.safeParse({ status: "deleting" }).success).toBe(false);
    expect(SetStatusBodySchema.safeParse({ status: "active", role: "admin" }).success).toBe(false);
  });

  it("refusals map to their API errors", () => {
    const status = (e: unknown) => {
      try {
        toAdminProblem(e);
      } catch (p) {
        return p instanceof ApiProblem ? `${p.status} ${p.code}` : "rethrown";
      }
    };
    expect(status(new AdminActionError("NOT_FOUND", "User not found."))).toBe("404 NOT_FOUND");
    expect(status(new AdminActionError("ALREADY_EXISTS", "x"))).toBe("409 ALREADY_EXISTS");
    expect(status(new AdminActionError("INVALID_STATE", "x", { reason: "self" }))).toBe("409 INVALID_STATE");
    expect(status(new InvalidAdminCursorError())).toBe("400 INVALID_INPUT");
    expect(status(new Error("boom"))).toBe("rethrown");
  });

  it("N days left to restore", () => {
    const now = new Date("2026-12-02T10:00:00Z");
    expect(daysLeftUntil(new Date("2026-12-31T10:00:00Z"), now)).toBe(29);
    expect(daysLeftUntil(new Date("2026-12-02T11:00:00Z"), now)).toBe(1);
    expect(daysLeftUntil(new Date("2026-12-01T10:00:00Z"), now)).toBe(0);
  });
});

describe("suspended log-in message", () => {
  it("names the contact email", () => {
    expect(AUTH_MESSAGES.ACCOUNT_SUSPENDED).toBe(`Your account is suspended. Contact us at ${SITE.contactEmail}.`);
  });
});

describe("npm run db -- make-admin (input checks, no database)", () => {
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const code = await runDbCommand(argv, (l) => out.push(...l), {});
    return { code, text: out.join("\n") };
  };

  it.each([
    [["make-admin"], "needs exactly one email"],
    [["make-admin", "a@example.com", "b@example.com"], "needs exactly one email"],
    [["make-admin", "priya@"], "doesn't look like an email"],
    [["make-admin", "a@example.com", "--force"], "Unknown option"],
  ])("explains bad input %j", async (argv, expected) => {
    const r = await run(argv);
    expect(r.code).toBe(2);
    expect(r.text).toContain(expected);
  });

  it("a good command without database settings sends nothing", async () => {
    const r = await run(["make-admin", "A@Example.com", "--apply"]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("nothing was sent to MongoDB");
  });
});
