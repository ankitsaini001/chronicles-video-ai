import { readFileSync } from "node:fs";
import path from "node:path";
import {
  adminJobOwner,
  adminRetryableNow,
  aiWorkPause,
  API_RATE_LIMITS,
  AI_PAUSE_MESSAGES,
  allowedActionsFor,
  appTodayUsage,
  CEILING_SETTINGS_DEFAULTS,
  failedChangeFor,
  indiaDay,
  LIMIT_SETTINGS_DEFAULTS,
  limitsOf,
  listAdminJobs,
  MAINTENANCE_DEFAULTS,
  newPlanJob,
  ProjectActionError,
  readSettings,
  scheduledForOf,
  toAdminJobs,
  toAppSettings,
  toProjectResource,
  updateSettings,
  wasStuckJob,
  type AppSettings,
  type JobDocument,
  type PostDocument,
  type ProjectDocument,
} from "@bytereel/db";
import { type Db, ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { ADMIN_RETRY_RACE, adminRetryError, EmptyBodySchema, jobsQuery, UpdateSettingsBodySchema } from "../apps/web/lib/admin/api";
import { pauseProblem } from "../apps/web/lib/api/ai-pause";
import { ApiProblem, handleApiRequest, type ApiDeps, type ApiEndpoint } from "../apps/web/lib/api/v1";
import type { SessionUser } from "../apps/web/lib/auth/session";
import { zonedDateTime } from "../apps/web/lib/admin/format";
import { jobStatusText, monthResetText, retryAction, retryDialogLines, todayHeaderText } from "../apps/web/lib/admin/view-text";
import { MAINTENANCE_TITLE, PAUSED_TITLE, pausedParts, pausedText, pausedTodayText } from "../apps/web/lib/paused-messages";
import { requestsUsedUpText } from "../apps/web/lib/storyboard/changes";

// F36 (docs/features/F36-admin-jobs-spend.md): the new settings sections (maintenance, limits per creator,
// limits for the whole app), the pause of new AI / video work (503 MAINTENANCE / SPEND_CEILING), the Jobs
// list's hints (Retry / "Was stuck"), I8–I10 access, and the settings-driven limits. Hand-made fake
// databases; the real flows run end to end in tools/e2e/f36-admin-jobs-limits.ts on bytereel_test.

const ADMIN_ID = "67330c1a9f1e4b2a7c0d1e01";
const OWNER = new ObjectId("67330c1a9f1e4b2a7c0d1e02");
const PROJECT = new ObjectId("67330d5e9f1e4b2a7c0d2a10");
const VERSION = new ObjectId("67330d5e9f1e4b2a7c0d2b20");
const OTHER_VERSION = new ObjectId("67330d5e9f1e4b2a7c0d2b21");
const RENDER = new ObjectId("67330d5e9f1e4b2a7c0d2c30");
const POST = new ObjectId("67330d5e9f1e4b2a7c0d2d40");
// 2026-12-07 15:00 IST: the India day runs 2026-12-06T18:30Z → 2026-12-07T18:30Z.
const NOW = new Date("2026-12-07T09:30:00.000Z");

type Doc = Record<string, any>;

// ---------- a settings store with an audit log ----------

function settingsStore(initial: Doc | null = null) {
  let doc: Doc | null = initial ? structuredClone(initial) : null;
  const audits: Doc[] = [];
  const collection = (name: string) => {
    if (name === "settings") {
      return {
        findOne: async () => (doc ? structuredClone(doc) : null),
        insertOne: async (d: Doc) => {
          if (doc) throw Object.assign(new Error("dup"), { code: 11000 });
          doc = structuredClone(d);
        },
        updateOne: async (filter: Doc, update: Doc) => {
          if (!doc || doc.version !== filter.version) return { matchedCount: 0, modifiedCount: 0 };
          for (const [k, v] of Object.entries(update.$set as Doc)) {
            const [section, field] = k.split(".");
            if (field) doc[section!] = { ...(doc[section!] ?? {}), [field]: v };
            else doc[k] = v;
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    }
    if (name === "auditLogs") return { insertOne: async (d: Doc) => void audits.push(d) };
    throw new Error(`unexpected collection ${name}`);
  };
  const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: async () => undefined };
  return { db: { client: { startSession: () => session }, collection } as unknown as Db, audits, doc: () => doc };
}

describe("settings: the F36 sections", () => {
  it("never saved → the defaults: maintenance off, 3 videos / 5 projects / 20 requests / 3,000 characters, 9,000 / 400 / ₹100 for the app", async () => {
    const s = await readSettings(settingsStore().db);
    expect(s.maintenance).toEqual({ active: false, message: null });
    expect(s.limits).toEqual({ videosPerUserPerDay: 3, projectsPerUserPerDay: 5, planRequestsPerProject: 20, voiceCharactersPerUserPerMonth: 3000 });
    expect(s.ceilings).toEqual({ elevenLabsCharactersPerMonth: 9000, geminiRequestsPerDay: 400, spendInrPerDay: 100 });
    expect(limitsOf(s)).toEqual({ videosPerDay: 3, projectsPerDay: 5, voiceCharactersPerMonth: 3000, planRequestsPerProject: 20, brainstormsPerDay: 30, appVoiceCharactersPerMonth: 9000 });
  });

  it("a stored field out of range or of the wrong type reads as its default; 0 stays 0", () => {
    const s = toAppSettings({ _id: "global", version: 3, limits: { videosPerUserPerDay: 0, projectsPerUserPerDay: 101, planRequestsPerProject: 0, voiceCharactersPerUserPerMonth: "9" }, ceilings: { geminiRequestsPerDay: 0, spendInrPerDay: 2.5 }, maintenance: { active: "yes", message: 7 } } as never);
    expect(s.limits).toEqual({ videosPerUserPerDay: 0, projectsPerUserPerDay: 5, planRequestsPerProject: 20, voiceCharactersPerUserPerMonth: 3000 });
    expect(s.ceilings).toEqual({ elevenLabsCharactersPerMonth: 9000, geminiRequestsPerDay: 0, spendInrPerDay: 100 });
    expect(s.maintenance).toEqual(MAINTENANCE_DEFAULTS);
  });

  it("one save of several sections: version 1, one audit with only the changed fields; the maintenance message is trimmed", async () => {
    const f = settingsStore();
    const out = await updateSettings(f.db, {
      adminId: ADMIN_ID,
      expectedVersion: 0,
      now: NOW,
      changes: { maintenance: { active: true, message: "  Back in 30 minutes.  " }, limits: { ...LIMIT_SETTINGS_DEFAULTS, videosPerUserPerDay: 1 }, ceilings: CEILING_SETTINGS_DEFAULTS },
    });
    expect(out.change).toBe("changed");
    expect(out.settings).toMatchObject({ version: 1, maintenance: { active: true, message: "Back in 30 minutes." }, limits: { videosPerUserPerDay: 1 } });
    expect(f.doc()).toMatchObject({ _id: "global", version: 1, maintenance: { active: true, message: "Back in 30 minutes." }, limits: { videosPerUserPerDay: 1, projectsPerUserPerDay: 5 } });
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]!.data).toEqual({
      from: { maintenance: { active: false, message: null }, limits: { videosPerUserPerDay: 3 } },
      to: { maintenance: { active: true, message: "Back in 30 minutes." }, limits: { videosPerUserPerDay: 1 } },
    });
  });

  it("the next save changes only the given sections (the emails stay as saved); an empty message is null", async () => {
    const f = settingsStore({ _id: "global", version: 4, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 10 }, maintenance: { active: true, message: "Old" } });
    const out = await updateSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 4, changes: { maintenance: { active: false, message: "   " } } });
    expect(out.settings.version).toBe(5);
    expect(f.doc()).toMatchObject({ version: 5, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 10 }, maintenance: { active: false, message: null } });
    expect(f.audits[0]!.data).toEqual({ from: { maintenance: { active: true, message: "Old" } }, to: { maintenance: { active: false, message: null } } });
  });

  it.each([
    ["limits", { ...LIMIT_SETTINGS_DEFAULTS, videosPerUserPerDay: 51 }],
    ["limits", { ...LIMIT_SETTINGS_DEFAULTS, planRequestsPerProject: 0 }],
    ["limits", { ...LIMIT_SETTINGS_DEFAULTS, voiceCharactersPerUserPerMonth: 1_000_001 }],
    ["ceilings", { ...CEILING_SETTINGS_DEFAULTS, geminiRequestsPerDay: 100_001 }],
    ["ceilings", { ...CEILING_SETTINGS_DEFAULTS, spendInrPerDay: -1 }],
    ["maintenance", { active: true, message: "x".repeat(301) }],
  ])("%s %j never reaches the database (RangeError)", async (section, value) => {
    const f = settingsStore();
    await expect(updateSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 0, changes: { [section]: value } as never })).rejects.toBeInstanceOf(RangeError);
    expect(f.doc()).toBeNull();
  });
});

describe("I12 body: the F36 sections", () => {
  const full = {
    expectedVersion: 2,
    emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 },
    maintenance: { active: true, message: "Back soon." },
    limits: { videosPerUserPerDay: 0, projectsPerUserPerDay: 100, planRequestsPerProject: 1, voiceCharactersPerUserPerMonth: 1_000_000 },
    ceilings: { elevenLabsCharactersPerMonth: 0, geminiRequestsPerDay: 100_000, spendInrPerDay: 0 },
  };
  const ok = (body: unknown) => UpdateSettingsBodySchema.safeParse(body).success;

  it("every section at its edges is accepted; one section alone too", () => {
    expect(ok(full)).toBe(true);
    expect(ok({ expectedVersion: 0, limits: full.limits })).toBe(true);
    expect(ok({ expectedVersion: 0, maintenance: { active: false, message: null } })).toBe(true);
  });

  it.each([
    ["no section at all", { expectedVersion: 0 }],
    ["a section missing a field", { expectedVersion: 0, limits: { videosPerUserPerDay: 3 } }],
    ["videos a day 51", { ...full, limits: { ...full.limits, videosPerUserPerDay: 51 } }],
    ["projects a day 101", { ...full, limits: { ...full.limits, projectsPerUserPerDay: 101 } }],
    ["storyboard requests 0", { ...full, limits: { ...full.limits, planRequestsPerProject: 0 } }],
    ["storyboard requests 201", { ...full, limits: { ...full.limits, planRequestsPerProject: 201 } }],
    ["voice characters 1,000,001", { ...full, ceilings: { ...full.ceilings, elevenLabsCharactersPerMonth: 1_000_001 } }],
    ["Gemini a day 1.5", { ...full, ceilings: { ...full.ceilings, geminiRequestsPerDay: 1.5 } }],
    ["₹ a day 100,001", { ...full, ceilings: { ...full.ceilings, spendInrPerDay: 100_001 } }],
    ["a message of 301 characters", { ...full, maintenance: { active: true, message: "x".repeat(301) } }],
    ["active as text", { ...full, maintenance: { active: "true", message: null } }],
    ["an unknown field", { ...full, limits: { ...full.limits, brainstormsPerDay: 10 } }],
    ["an unknown section", { ...full, models: { gemini: "x" } }],
  ])("%s → 400", (_name, body) => {
    expect(ok(body)).toBe(false);
  });
});

// ---------- the pause of new AI / video work ----------

function pauseDb(input: { settings?: Doc | null; gemini?: number; spend?: number; voice?: number; videos?: number }) {
  const calls: string[] = [];
  const collection = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => (filter: Doc) => {
          calls.push(`${name}.${method}`);
          if (name === "settings" && method === "findOne") return Promise.resolve(input.settings ?? null);
          if (name === "providerUsage" && method === "countDocuments") {
            expect(filter).toMatchObject({ provider: "gemini", at: indiaRange() });
            return Promise.resolve(input.gemini ?? 0);
          }
          if (name === "providerUsage" && method === "aggregate") return { toArray: async () => (input.spend === undefined ? [] : [{ total: input.spend }]) };
          if (name === "usageCounters" && method === "findOne") return Promise.resolve(input.voice === undefined ? null : { count: input.voice });
          if (name === "renders" && method === "countDocuments") {
            // Review N5: new videos only (a caption fix renders again with an override set).
            expect(filter).toMatchObject({ status: "ready", captionOverrideSetId: null, readyAt: indiaRange() });
            return Promise.resolve(input.videos ?? 0);
          }
          throw new Error(`unexpected ${name}.${method}`);
        },
      },
    );
  return { db: { collection } as unknown as Db, calls };
}

const indiaRange = () => ({ $gte: new Date("2026-12-06T18:30:00.000Z"), $lt: new Date("2026-12-07T18:30:00.000Z") });
const withCeilings = (ceilings: Partial<AppSettings["ceilings"]>, more: Doc = {}) => ({ _id: "global", version: 2, ceilings: { ...CEILING_SETTINGS_DEFAULTS, ...ceilings }, ...more });

describe("aiWorkPause (C2, D5, D8, E2, C7, H1, I9)", () => {
  it("the India day: midnight to midnight IST", () => {
    expect(indiaDay(NOW)).toEqual({ from: new Date("2026-12-06T18:30:00.000Z"), to: new Date("2026-12-07T18:30:00.000Z") });
  });

  it("under both daily limits → null (work may start)", async () => {
    expect(await aiWorkPause(pauseDb({ gemini: 399, spend: 99.99 }).db, NOW)).toBeNull();
  });

  it("maintenance comes first: no count is even read; the admin's message travels along", async () => {
    const f = pauseDb({ settings: withCeilings({}, { maintenance: { active: true, message: "Back at 4 pm." } }), gemini: 10_000 });
    expect(await aiWorkPause(f.db, NOW)).toEqual({ code: "MAINTENANCE", message: AI_PAUSE_MESSAGES.MAINTENANCE, adminMessage: "Back at 4 pm." });
    expect(f.calls).toEqual(["settings.findOne"]);
  });

  it("Gemini requests reach the limit (400 of 400) → SPEND_CEILING gemini_requests_day until midnight IST", async () => {
    expect(await aiWorkPause(pauseDb({ gemini: 400 }).db, NOW)).toEqual({ code: "SPEND_CEILING", message: "Video generation is paused for today", ceiling: "gemini_requests_day", resetsAt: new Date("2026-12-07T18:30:00.000Z") });
  });

  it("₹ spent reaches the limit → spend_inr_day; a saved lower limit applies at once", async () => {
    expect(await aiWorkPause(pauseDb({ gemini: 3, spend: 100 }).db, NOW)).toMatchObject({ code: "SPEND_CEILING", ceiling: "spend_inr_day" });
    expect(await aiWorkPause(pauseDb({ settings: withCeilings({ geminiRequestsPerDay: 3 }), gemini: 3 }).db, NOW)).toMatchObject({ ceiling: "gemini_requests_day" });
  });

  it("a limit of 0 pauses the work now", async () => {
    expect(await aiWorkPause(pauseDb({ settings: withCeilings({ spendInrPerDay: 0 }) }).db, NOW)).toMatchObject({ code: "SPEND_CEILING", ceiling: "spend_inr_day" });
  });

  it("pauseProblem: 503 with the documented details", () => {
    const daily = pauseProblem({ code: "SPEND_CEILING", message: AI_PAUSE_MESSAGES.PAUSED_TODAY, ceiling: "gemini_requests_day", resetsAt: new Date("2026-12-07T18:30:00.000Z") });
    expect(daily).toBeInstanceOf(ApiProblem);
    expect(daily).toMatchObject({ status: 503, code: "SPEND_CEILING", message: "Video generation is paused for today", details: { ceiling: "gemini_requests_day", resetsAt: "2026-12-07T18:30:00.000Z" } });
    expect(pauseProblem({ code: "MAINTENANCE", message: AI_PAUSE_MESSAGES.MAINTENANCE, adminMessage: null })).toMatchObject({ status: 503, code: "MAINTENANCE", details: { message: null } });
  });

  it("pausedText: the screens' lines (design), the maintenance message as it is, anything else untouched", () => {
    expect(PAUSED_TITLE).toBe("Video generation is paused for today");
    expect(pausedText({ code: "SPEND_CEILING", details: { ceiling: "spend_inr_day" } }, "storyboard")).toBe(
      "Video generation is paused for today. The app reached its daily limit. Your storyboard is saved: come back after midnight (India time) to make the video.",
    );
    expect(pausedTodayText("plan")).toBe("Video generation is paused for today. Your idea is saved. Try again after midnight (India time).");
    expect(pausedText({ code: "MAINTENANCE", message: "Maintenance in progress." }, "idea")).toBe("Maintenance in progress.");
    // The monthly voice ceiling keeps its own F27 sentence.
    expect(pausedText({ code: "SPEND_CEILING", details: { ceiling: "voice_characters_per_month" } }, "video")).toBeNull();
    expect(pausedText({ code: "QUOTA_EXCEEDED" }, "idea")).toBeNull();
  });
});

describe("I10 the Today box (appTodayUsage)", () => {
  it("each app limit with used, limit, percent and reset; videos made today", async () => {
    const out = await appTodayUsage(pauseDb({ settings: withCeilings({ spendInrPerDay: 0 }), voice: 7200, gemini: 328, spend: 0, videos: 4 }).db, NOW);
    expect(out.videosToday).toBe(4);
    expect(out.resetsAt).toBe("2026-12-07T18:30:00.000Z");
    expect(out.ceilings).toEqual([
      // The app-wide voice month is the UTC calendar month (F27).
      { name: "elevenlabs_characters_month", used: 7200, limit: 9000, percent: 80, period: "month", resetsAt: "2027-01-01T00:00:00.000Z" },
      { name: "gemini_requests_day", used: 328, limit: 400, percent: 82, period: "day", resetsAt: "2026-12-07T18:30:00.000Z" },
      // A limit of 0 is reached (paused), so the bar is full.
      { name: "spend_inr_day", used: 0, limit: 0, percent: 100, period: "day", resetsAt: "2026-12-07T18:30:00.000Z" },
    ]);
  });
});

// ---------- the Jobs list (I8) and Retry (I9) ----------

function projectDoc(overrides: Partial<ProjectDocument> = {}): ProjectDocument {
  return {
    _id: PROJECT,
    ownerId: OWNER,
    schemaVersion: 1,
    title: "UPI explained",
    language: "en",
    voiceGender: "female",
    input: { type: "topic", text: "UPI explained", brainstormChoice: null },
    state: "storyboard_ready",
    currentPlanVersionId: VERSION,
    approvedPlanVersionId: null,
    currentRenderId: null,
    activeJobId: null,
    stateVersion: 3,
    planRequestCount: 1,
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    ...overrides,
  } as ProjectDocument;
}

function job(type: JobDocument["type"], overrides: Partial<JobDocument> = {}): JobDocument {
  const base = newPlanJob({ ownerId: OWNER, projectId: PROJECT, project: projectDoc(), now: NOW });
  return { ...base, type, state: "failed", error: { code: "PROVIDER_BUSY", message: "", retryable: true }, inputRef: { ...base.inputRef, planVersionId: VERSION }, ...overrides } as JobDocument;
}

const post = (overrides: Partial<PostDocument> = {}) => ({ _id: POST, state: "publish_failed", jobId: null, lastError: { code: "META_DOWN" }, ...overrides }) as unknown as PostDocument;

describe("adminRetryableNow: the creator's Try again rules, read only", () => {
  it("storyboard: a failed retryable job of a plan_failed project under the request limit (from Settings)", () => {
    const failedPlan = projectDoc({ state: "plan_failed", currentPlanVersionId: null, planRequestCount: 20 });
    expect(adminRetryableNow(job("plan"), failedPlan, null, 20)).toBe(false);
    expect(adminRetryableNow(job("plan"), failedPlan, null, 25)).toBe(true);
    expect(adminRetryableNow(job("plan", { error: { code: "BAD_INPUT", message: "", retryable: false } }), { ...failedPlan, planRequestCount: 1 }, null, 20)).toBe(false);
  });

  it("change request: only on the storyboard version it was asked on", () => {
    expect(adminRetryableNow(job("revise"), projectDoc(), null, 20)).toBe(true);
    expect(adminRetryableNow(job("revise"), projectDoc({ currentPlanVersionId: OTHER_VERSION }), null, 20)).toBe(false);
  });

  it("video: only while that version is still the approved one", () => {
    expect(adminRetryableNow(job("generate"), projectDoc({ state: "generate_failed", approvedPlanVersionId: VERSION }), null, 20)).toBe(true);
    expect(adminRetryableNow(job("generate"), projectDoc({ state: "generate_failed", approvedPlanVersionId: null }), null, 20)).toBe(false);
  });

  it("caption fix: only for the current video", () => {
    const ready = projectDoc({ state: "video_ready", currentRenderId: RENDER, approvedPlanVersionId: VERSION });
    expect(adminRetryableNow(job("caption", { inputRef: { renderId: RENDER } as never }), ready, null, 20)).toBe(true);
    expect(adminRetryableNow(job("caption", { inputRef: { renderId: new ObjectId() } as never }), ready, null, 20)).toBe(false);
  });

  it("publish: the post's own failed job; never a missed schedule", () => {
    const failed = projectDoc({ state: "publish_failed", currentRenderId: RENDER });
    const publishJob = job("publish", { inputRef: { postId: POST } as never });
    expect(adminRetryableNow(publishJob, failed, post({ jobId: publishJob._id }), 20)).toBe(true);
    expect(adminRetryableNow(publishJob, failed, post({ jobId: publishJob._id, lastError: { code: "SCHEDULE_MISSED" } as never }), 20)).toBe(false);
  });

  it("never with a job running, an archived project, a missing project or a switched-off language", () => {
    expect(adminRetryableNow(job("revise"), projectDoc({ activeJobId: new ObjectId() }), null, 20)).toBe(false);
    expect(adminRetryableNow(job("revise"), projectDoc({ state: "archived" }), null, 20)).toBe(false);
    expect(adminRetryableNow(job("revise"), null, null, 20)).toBe(false);
    expect(adminRetryableNow(job("revise"), projectDoc({ language: "hi" }), null, 20)).toBe(false);
  });

  it("wasStuck: only a failed job whose stage error names the stuck-job rule", () => {
    const stuck = job("plan", { stages: [{ name: "plan", state: "failed", error: { code: "STUCK", message: "No progress for 10 minutes (stuck-job rule)." } }] as never });
    expect(wasStuckJob(stuck)).toBe(true);
    expect(wasStuckJob({ ...stuck, state: "queued" })).toBe(false);
    expect(wasStuckJob(job("plan", { stages: [] as never }))).toBe(false);
  });
});

describe("I8 query (jobsQuery)", () => {
  const q = (search: string) => jobsQuery(new URL(`http://localhost:3230/api/v1/admin/jobs${search}`));

  it("defaults: failed, every type, 50", () => {
    expect(q("")).toEqual({ filter: "failed", type: null, limit: 50, cursor: null });
    expect(q("?filter=stuck&type=generate&limit=10")).toMatchObject({ filter: "stuck", type: "generate", limit: 10 });
  });

  it.each(["?filter=all", "?type=render", "?limit=0", "?filter=failed&filter=stuck"])("%s → 400 INVALID_INPUT", (search) => {
    expect(() => q(search)).toThrow(ApiProblem);
    try {
      q(search);
    } catch (error) {
      expect(error).toMatchObject({ status: 400, code: "INVALID_INPUT" });
    }
  });
});

describe("I8/I9 are admins only; I10 is for all staff", () => {
  const user = (role: "creator" | "manager" | "admin"): SessionUser => ({ id: ADMIN_ID, name: "A", email: "a@example.com", role, timezone: "Asia/Kolkata", defaultLanguage: "en", defaultVoiceGender: "female", createdAt: "2026-11-12T04:30:00.000Z" });
  const deps = (role: "creator" | "manager" | "admin"): ApiDeps => ({
    appOrigins: ["http://localhost:3230"],
    getUser: async () => user(role),
    hitRateLimit: async (rule) => ({ allowed: true, count: 1, limit: rule.limit, resetsAt: new Date(), retryAfterSeconds: 1 }),
    logError: () => undefined,
  });
  const root = path.join(import.meta.dirname, "..", "apps", "web", "app");
  const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), "utf8");

  it("the route files: I8 and I9 access admin (I9 idempotent), I10 access staff", () => {
    expect(read("api", "v1", "admin", "jobs", "route.ts")).toMatch(/^\s+access: "admin",$/m);
    const retry = read("api", "v1", "admin", "jobs", "[jobId]", "retry", "route.ts");
    expect(retry).toMatch(/^\s+access: "admin",$/m);
    expect(retry).toMatch(/^\s+idempotent: true,$/m);
    expect(retry).toContain("adminJobRetriedAudit");
    expect(read("api", "v1", "admin", "usage", "route.ts")).toMatch(/^\s+access: "staff",$/m);
  });

  it("the pipeline: a manager gets 403 admin_only on an admin route and 200 on a staff route; a creator 403 on both", async () => {
    const req = () => new Request("http://localhost:3230/api/v1/admin/jobs");
    const admin: ApiEndpoint = { access: "admin", rateLimit: API_RATE_LIMITS.adminPerUser, handle: async () => ({ ok: true }) };
    const staff: ApiEndpoint = { access: "staff", rateLimit: API_RATE_LIMITS.adminPerUser, handle: async () => ({ ok: true }) };
    const manager = await handleApiRequest(req(), admin, deps("manager"));
    expect(manager.status).toBe(403);
    expect((await manager.json()).error).toMatchObject({ code: "FORBIDDEN", details: { reason: "admin_only" } });
    expect((await handleApiRequest(req(), staff, deps("manager"))).status).toBe(200);
    expect((await handleApiRequest(req(), admin, deps("creator"))).status).toBe(403);
    expect((await handleApiRequest(req(), staff, deps("creator"))).status).toBe(403);
    expect((await handleApiRequest(req(), admin, deps("admin"))).status).toBe(200);
  });

  it("the page: Jobs and Settings tabs for admins only (a manager opening either is sent to the first tab); the Today box on API costs", () => {
    const page = read("(admin)", "admin", "page.tsx");
    expect(page).toContain('{ key: "jobs", label: "Jobs", adminOnly: true }');
    expect(page).toContain('if ((raw === "settings" || raw === "jobs") && user.role !== "admin") redirect("/admin?tab=invites");');
    expect(page).toContain("<TodayBox usage={await appTodayUsage(db)} canEditLimits={user.role === \"admin\"} />");
  });

  it("every gated route checks the pause (C2, D5, D8, E2, C7, H1, I9)", () => {
    const gated: [string, string][] = [
      [read("api", "v1", "projects", "route.ts"), "assertAiWorkAllowed"],
      [read("api", "v1", "projects", "[projectId]", "revisions", "route.ts"), "assertAiWorkAllowed"],
      [read("api", "v1", "projects", "[projectId]", "storyboard-approval", "route.ts"), "aiWorkPause"],
      [read("api", "v1", "jobs", "[jobId]", "retry", "route.ts"), "assertAiWorkAllowed"],
      [read("api", "v1", "brainstorm", "route.ts"), "checkPause"],
      [read("api", "v1", "projects", "[projectId]", "caption-suggestions", "route.ts"), "checkPause"],
      [read("api", "v1", "admin", "jobs", "[jobId]", "retry", "route.ts"), "assertAiWorkAllowed"],
    ];
    for (const [source, check] of gated) expect(source).toContain(check);
  });
});

// ---------- the settings-driven limits ----------

describe("the AI requests per project follow Settings", () => {
  it("allowedActionsFor: at 20 requests 'Ask for changes' is gone with the default limit, back with 25", () => {
    const at20 = projectDoc({ planRequestCount: 20 });
    expect(allowedActionsFor(at20, null, null)).not.toContain("request_revision");
    expect(allowedActionsFor(at20, null, null, { planRequestLimit: 25 })).toContain("request_revision");
    expect(allowedActionsFor(projectDoc({ planRequestCount: 2 }), null, null, { planRequestLimit: 2 })).not.toContain("request_revision");
  });

  it("failedChangeFor: Try again only under the saved limit", () => {
    const failed = job("revise");
    const newest = { jobId: failed._id.toHexString() };
    expect(failedChangeFor(projectDoc({ planRequestCount: 20 }), failed, newest)?.canRetry).toBe(false);
    expect(failedChangeFor(projectDoc({ planRequestCount: 20 }), failed, newest, 21)?.canRetry).toBe(true);
  });

  it("review S2: toProjectResource uses the saved limit (a lowered limit hides 'Ask for changes' and Try again)", () => {
    const failed = job("revise");
    const at5 = projectDoc({ planRequestCount: 5 });
    expect(toProjectResource(at5, { latestReviseJob: failed, planRequestLimit: 20 }).allowedActions).toEqual(expect.arrayContaining(["request_revision", "retry_job"]));
    const lowered = toProjectResource(at5, { latestReviseJob: failed, planRequestLimit: 5 }).allowedActions;
    expect(lowered).not.toContain("request_revision");
    expect(lowered).not.toContain("retry_job");
  });
});

// ---------- code review fixes (S3, N4, N10, N11) ----------

/** A jobs / users / projects / posts / settings database that records the `jobs.find` filters and options. */
function jobsDb(docs: JobDocument[] = []) {
  const finds: { filter: Doc; options: Doc }[] = [];
  const collection = (name: string) => ({
    find: (filter: Doc, options: Doc = {}) => {
      if (name === "jobs") finds.push({ filter, options });
      return { toArray: async () => (name === "jobs" ? docs : []) };
    },
    findOne: async () => null,
  });
  return { db: { collection } as unknown as Db, finds };
}

describe("I8 review S3: the stuck-job check runs on the first page only, never on a scheduled post", () => {
  it("first page: the settle query leaves out queued publish jobs; the stuck filter uses the same rule", async () => {
    const f = jobsDb();
    const settled: string[] = [];
    await listAdminJobs(f.db, { filter: "stuck", now: NOW }, async (j) => void settled.push(j._id.toHexString()));
    const [settle, list] = f.finds;
    const quiet = { state: { $in: ["queued", "running"] }, updatedAt: { $lt: new Date(NOW.getTime() - 10 * 60_000) }, $nor: [{ type: "publish", state: "queued" }] };
    expect(settle).toMatchObject({ filter: quiet, options: { sort: { updatedAt: 1 }, limit: 50 } });
    expect(list!.filter).toEqual(quiet);
  });

  it("a later page (cursor, 'Load more') only reads: no stuck-job check", async () => {
    const first = await listAdminJobs(jobsDb([job("plan"), job("plan", { _id: new ObjectId() })]).db, { filter: "failed", limit: 1, now: NOW });
    expect(first.nextCursor).toEqual(expect.any(String));
    const f = jobsDb();
    let settles = 0;
    await listAdminJobs(f.db, { filter: "failed", cursor: first.nextCursor, now: NOW }, async () => void settles++);
    expect(f.finds).toHaveLength(1);
    expect(settles).toBe(0);
  });
});

describe("review N4: the owner's timezone for the admin's Retry", () => {
  const ownerDb = (user: Doc | null) => ({ collection: () => ({ findOne: async () => user }) }) as unknown as Db;
  it.each([
    ["America/New_York", "America/New_York"],
    ["Mars/Olympus", "Asia/Kolkata"],
    [undefined, "Asia/Kolkata"],
    [42, "Asia/Kolkata"],
  ])("stored %j → %s", async (stored, expected) => {
    expect((await adminJobOwner(ownerDb({ _id: OWNER, email: "a@example.com", status: "active", timezone: stored }), { ownerId: OWNER }))?.timezone).toBe(expected);
  });
  it("no account → null", async () => {
    expect(await adminJobOwner(ownerDb(null), { ownerId: OWNER })).toBeNull();
  });
});

describe("review N10, N11", () => {
  it("a race with the creator is told in admin words (same code and details); other errors pass unchanged", () => {
    const stale = adminRetryError(new ProjectActionError("STALE_VERSION", "This project changed in another tab, refresh.", { currentStateVersion: 4 }));
    expect(stale).toMatchObject({ code: "STALE_VERSION", message: ADMIN_RETRY_RACE.STALE_VERSION, details: { currentStateVersion: 4 } });
    expect(adminRetryError(new ProjectActionError("JOB_ALREADY_RUNNING", "We're still working on the previous step."))).toMatchObject({ message: ADMIN_RETRY_RACE.JOB_ALREADY_RUNNING });
    const other = new ProjectActionError("QUOTA_EXCEEDED", "This project has reached 20 storyboard requests.");
    expect(adminRetryError(other)).toBe(other);
  });
  it("EmptyBodySchema: {} only", () => {
    expect(EmptyBodySchema.safeParse({}).success).toBe(true);
    expect(EmptyBodySchema.safeParse({ force: true }).success).toBe(false);
  });
});

// ---------- browser-QA fixes (Q1, Q3, N1, N2, N5) ----------

describe("QA Q1: the AI requests limit in the creator's words", () => {
  it("the used-up sentence names the saved limit", () => {
    expect(requestsUsedUpText(7)).toBe("This project has used all 7 of its AI requests. You can still edit the narration yourself, or start a new project.");
  });
  it("no screen hard-codes the old 20 (the storyboard's Ask for changes panel)", () => {
    const src = readFileSync(path.join(import.meta.dirname, "..", "apps", "web", "components", "storyboard", "ChangesPanel.tsx"), "utf8");
    expect(src).not.toMatch(/all its 20|20 AI changes/);
    expect(src).toContain("requestsUsedUpText(props.requestLimit)");
  });
});

describe("QA Q3: the Jobs list rows", () => {
  const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
  it("a scheduled post's waiting publish job → 'Scheduled for <time>' in the admin's timezone, no 'no update'", () => {
    const sleeping = { type: "publish", state: "queued", updatedAt: at(120), scheduledFor: "2026-12-08T13:30:00.000Z" };
    expect(jobStatusText(sleeping, NOW, "Asia/Kolkata")).toBe("Scheduled for 8 Dec 2026, 7:00 PM IST");
    expect(jobStatusText(sleeping, NOW, "America/New_York")).toBe("Scheduled for 8 Dec 2026, 8:30 AM America/New_York");
    expect(jobStatusText({ ...sleeping, scheduledFor: null }, NOW, "Asia/Kolkata")).toBe("Waiting to start");
  });
  it("other jobs: how long a queued or running job hasn't moved; finished ones just their state", () => {
    expect(jobStatusText({ type: "plan", state: "running", updatedAt: at(20), scheduledFor: null }, NOW, "Asia/Kolkata")).toBe("Running · no update for 20 min");
    expect(jobStatusText({ type: "generate", state: "succeeded", updatedAt: at(500), scheduledFor: null }, NOW, "Asia/Kolkata")).toBe("Done");
  });
  it("'Not retryable now' only on a failed job; nothing on a done, running or cancelled one", () => {
    expect(retryAction({ state: "failed", retryable: true })).toBe("retry");
    expect(retryAction({ state: "failed", retryable: false })).toBe("not_retryable");
    for (const state of ["succeeded", "running", "queued", "cancelled", "needs_input"]) expect(retryAction({ state, retryable: false })).toBe("none");
  });
  it("scheduledForOf: only a queued publish job with a post time", () => {
    const post = { scheduledAt: new Date("2026-12-08T13:30:00.000Z") };
    expect(scheduledForOf({ type: "publish", state: "queued" }, post)).toBe("2026-12-08T13:30:00.000Z");
    expect(scheduledForOf({ type: "publish", state: "running" }, post)).toBeNull();
    expect(scheduledForOf({ type: "publish", state: "queued" }, { scheduledAt: null })).toBeNull();
    expect(scheduledForOf({ type: "publish", state: "queued" }, null)).toBeNull();
  });
  it("toAdminJobs reads the post's time for a sleeping publish job (the I8 row's scheduledFor)", async () => {
    const postId = new ObjectId();
    const publish = job("publish", { state: "queued", error: null, inputRef: { postId } });
    const rows: Record<string, Doc[]> = { posts: [{ _id: postId, state: "scheduled", jobId: publish._id, lastError: null, scheduledAt: new Date("2026-12-08T13:30:00.000Z") }] };
    const db = { collection: (name: string) => ({ find: () => ({ toArray: async () => rows[name] ?? [] }), findOne: async () => null }) } as unknown as Db;
    const [row] = await toAdminJobs(db, [publish]);
    expect(row?.scheduledFor).toBe("2026-12-08T13:30:00.000Z");
  });
  it("zonedDateTime: an unknown zone falls back to India time", () => {
    expect(zonedDateTime("2026-12-08T13:30:00.000Z", "Mars/Olympus")).toBe("8 Dec 2026, 7:00 PM IST");
  });
});

describe("QA N1: pause sentences go in the amber paused box", () => {
  it("pausedParts splits the daily-limit and maintenance sentences; any other text → null", () => {
    expect(pausedParts(pausedTodayText("storyboard"))).toEqual({ title: `${PAUSED_TITLE}.`, rest: "The app reached its daily limit. Your storyboard is saved: come back after midnight (India time) to make the video." });
    expect(AI_PAUSE_MESSAGES.MAINTENANCE.startsWith(MAINTENANCE_TITLE)).toBe(true);
    expect(pausedParts(AI_PAUSE_MESSAGES.MAINTENANCE)).toEqual({ title: MAINTENANCE_TITLE, rest: "New AI and video work is paused for now. Please try again later." });
    expect(pausedParts("Something went wrong on our side. Please try again.")).toBeNull();
    expect(pausedParts(null)).toBeNull();
  });
});

describe("QA N2: the Retry dialog names each job type's own checks", () => {
  it("'the approved storyboard must still be the current one' only for a video job", () => {
    expect(retryDialogLines("generate").join(" ")).toContain("the approved storyboard must still be the current one");
    for (const type of ["plan", "revise", "caption", "publish"]) {
      expect(retryDialogLines(type).join(" ")).not.toContain("approved storyboard");
      expect(retryDialogLines(type)[0]).toMatch(/^The same checks as the creator's own Try again/);
    }
    expect(retryDialogLines("revise")[0]).toContain("AI requests left");
    expect(retryDialogLines("caption")[0]).toContain("the video must still be the project's current one");
  });
});

describe("QA N5: the Today box words", () => {
  it("the voice month resets on the 1st (UTC)", () => {
    expect(monthResetText("2027-01-01T00:00:00.000Z")).toBe("Resets 1 Jan (UTC)");
  });
  it("managers aren't sent to a Settings tab they can't open", () => {
    expect(todayHeaderText(true)).toBe("Daily limits reset at midnight India time. Limits are set in Settings.");
    expect(todayHeaderText(false)).toBe("Daily limits reset at midnight India time. An admin sets these limits.");
  });
});
