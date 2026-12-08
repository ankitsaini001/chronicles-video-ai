import { readFileSync } from "node:fs";
import path from "node:path";
import {
  API_RATE_LIMITS,
  AUTH_RATE_LIMITS,
  EMAIL_SETTINGS_DEFAULTS,
  IST_OFFSET_SECONDS,
  rateLimitWindow,
  resetEmailDay,
  readSettings,
  readSettingsOrDefaults,
  SETTINGS_MESSAGES,
  SettingsStaleError,
  toAppSettings,
  updateEmailSettings,
} from "@bytereel/db";
import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { UpdateSettingsBodySchema } from "../apps/web/lib/admin/api";
import { handleApiRequest, type ApiDeps, type ApiEndpoint } from "../apps/web/lib/api/v1";
import type { SessionUser } from "../apps/web/lib/auth/session";

// F35 (founder 2026-12-02): the global settings document with its first section, `emails` (the password-reset
// limits), I11/I12 (admins only). The database is a small hand-made fake; the real transaction runs end to end
// in tools/e2e/f35-reset-password.ts on bytereel_test.

const ADMIN_ID = "67330c1a9f1e4b2a7c0d1e01";

type Doc = Record<string, any>;

function fakeDb(initial: Doc | null = null, options: { failRead?: boolean } = {}) {
  let settingsDoc: Doc | null = initial ? { ...initial } : null;
  const audits: Doc[] = [];
  /** Lets a test change the document between the read and the write (another admin saving). */
  let beforeWrite: (() => void) | null = null;
  const collection = (name: string) => {
    if (name === "settings") {
      return {
        findOne: async () => {
          if (options.failRead) throw new Error("db down");
          return settingsDoc ? { ...settingsDoc, emails: { ...settingsDoc.emails } } : null;
        },
        insertOne: async (doc: Doc) => {
          beforeWrite?.();
          if (settingsDoc) throw Object.assign(new Error("dup"), { code: 11000 });
          settingsDoc = { ...doc };
        },
        updateOne: async (filter: Doc, update: Doc) => {
          beforeWrite?.();
          if (!settingsDoc || settingsDoc.version !== filter.version) return { matchedCount: 0, modifiedCount: 0 };
          for (const [k, v] of Object.entries(update.$set as Doc)) {
            if (k.startsWith("emails.")) settingsDoc.emails = { ...settingsDoc.emails, [k.slice(7)]: v };
            else settingsDoc[k] = v;
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    }
    if (name === "auditLogs") return { insertOne: async (doc: Doc) => void audits.push(doc) };
    throw new Error(`unexpected collection ${name}`);
  };
  const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: async () => undefined };
  return {
    db: { client: { startSession: () => session }, collection } as never,
    audits,
    doc: () => settingsDoc,
    setDoc: (d: Doc) => {
      settingsDoc = d;
    },
    onBeforeWrite: (fn: () => void) => {
      beforeWrite = fn;
    },
  };
}

describe("the settings document: defaults", () => {
  it("no document → version 0 and the defaults: 3 per address per India day, 50 per day", async () => {
    expect(EMAIL_SETTINGS_DEFAULTS).toEqual({ resetPerAddressPerDay: 3, resetPerDayApp: 50 });
    // F36 adds maintenance, limits and ceilings (tests/admin-jobs-limits.test.ts).
    expect(await readSettings(fakeDb().db)).toMatchObject({ version: 0, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 }, updatedAt: null, updatedBy: null });
  });

  it("a missing or out-of-range field reads as its default; a stored 0 per day stays 0 (switched off)", () => {
    expect(toAppSettings({ _id: "global", version: 4, emails: { resetPerDayApp: 0 } }).emails).toEqual({ resetPerAddressPerDay: 3, resetPerDayApp: 0 });
    expect(toAppSettings({ _id: "global", version: 4, emails: { resetPerAddressPerDay: 99, resetPerDayApp: 1.5 } as never }).emails).toEqual(EMAIL_SETTINGS_DEFAULTS);
    expect(toAppSettings({ _id: "global", version: 4 }).emails).toEqual(EMAIL_SETTINGS_DEFAULTS);
  });

  it("a read error → the defaults, logged (A7 keeps working)", async () => {
    const logged: string[] = [];
    const out = await readSettingsOrDefaults(fakeDb(null, { failRead: true }).db, (m) => void logged.push(m));
    expect(out.emails).toEqual(EMAIL_SETTINGS_DEFAULTS);
    expect(logged).toEqual(["Settings could not be read: using the defaults."]);
  });
});

describe("I12 save (updateEmailSettings)", () => {
  it("the first save inserts version 1; audit settings.updated { from, to } with only the changed fields, the admin as actor", async () => {
    const f = fakeDb();
    const now = new Date("2026-12-02T10:00:00Z");
    const out = await updateEmailSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 0, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 20 }, now });
    expect(out).toMatchObject({ change: "changed", settings: { version: 1, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 20 }, updatedAt: now.toISOString(), updatedBy: ADMIN_ID } });
    expect(f.doc()).toMatchObject({ _id: "global", version: 1, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 20 } });
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]).toMatchObject({ action: "settings.updated", subject: { type: "settings", id: "global" }, data: { from: { emails: { resetPerDayApp: 50 } }, to: { emails: { resetPerDayApp: 20 } } }, at: now });
    expect((f.audits[0]!.actorId as ObjectId).toHexString()).toBe(ADMIN_ID);
  });

  it("the next save: version + 1 (conditional on the version read)", async () => {
    const f = fakeDb({ _id: "global", version: 3, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } });
    const out = await updateEmailSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 3, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 0 } });
    expect(out.settings.version).toBe(4);
    expect(f.doc()).toMatchObject({ version: 4, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 0 } });
    expect(f.audits[0]!.data).toEqual({ from: { emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } }, to: { emails: { resetPerAddressPerDay: 5, resetPerDayApp: 0 } } });
  });

  it("nothing changed → unchanged, same version, no audit", async () => {
    const f = fakeDb({ _id: "global", version: 2, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } });
    const out = await updateEmailSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 2, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } });
    expect(out.change).toBe("unchanged");
    expect(out.settings.version).toBe(2);
    expect(f.audits).toHaveLength(0);
  });

  it("stale version: the page read an older version → SettingsStaleError (409 'Settings were changed by someone else. Reload and try again.'), nothing written", async () => {
    const f = fakeDb({ _id: "global", version: 5, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } });
    const error = await updateEmailSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 4, emails: { resetPerAddressPerDay: 4, resetPerDayApp: 50 } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SettingsStaleError);
    expect((error as SettingsStaleError).message).toBe("Settings were changed by someone else. Reload and try again.");
    expect(SETTINGS_MESSAGES.STALE).toBe((error as Error).message);
    expect(error).toMatchObject({ expectedVersion: 4, currentVersion: 5 });
    expect(f.doc()).toMatchObject({ version: 5, emails: { resetPerAddressPerDay: 3 } });
    expect(f.audits).toHaveLength(0);
  });

  it("another admin saves between the read and the write → stale (the conditional write matches nothing); also two first saves", async () => {
    const f = fakeDb({ _id: "global", version: 1, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } });
    f.onBeforeWrite(() => f.setDoc({ _id: "global", version: 2, emails: { resetPerAddressPerDay: 9, resetPerDayApp: 50 } }));
    await expect(updateEmailSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 1, emails: { resetPerAddressPerDay: 4, resetPerDayApp: 50 } })).rejects.toBeInstanceOf(SettingsStaleError);
    const g = fakeDb();
    g.onBeforeWrite(() => g.setDoc({ _id: "global", version: 1, emails: { resetPerAddressPerDay: 9, resetPerDayApp: 50 } }));
    await expect(updateEmailSettings(g.db, { adminId: ADMIN_ID, expectedVersion: 0, emails: { resetPerAddressPerDay: 4, resetPerDayApp: 50 } })).rejects.toBeInstanceOf(SettingsStaleError);
    expect([f.audits.length, g.audits.length]).toEqual([0, 0]);
  });

  it("out of range never reaches the database (RangeError)", async () => {
    const f = fakeDb();
    await expect(updateEmailSettings(f.db, { adminId: ADMIN_ID, expectedVersion: 0, emails: { resetPerAddressPerDay: 0, resetPerDayApp: 50 } })).rejects.toBeInstanceOf(RangeError);
    expect(f.doc()).toBeNull();
  });
});

describe("review S1: the per-address counter runs per India day", () => {
  it("rateLimitWindow with offsetSeconds: the window is midnight to midnight IST; other rules keep UTC-aligned windows", () => {
    const rule = AUTH_RATE_LIMITS.resetEmailPerEmail;
    expect(rateLimitWindow(rule, new Date("2026-12-02T18:29:59Z"))).toEqual({ start: new Date("2026-12-01T18:30:00Z"), end: new Date("2026-12-02T18:30:00Z") });
    expect(rateLimitWindow(rule, new Date("2026-12-02T18:30:00Z"))).toEqual({ start: new Date("2026-12-02T18:30:00Z"), end: new Date("2026-12-03T18:30:00Z") });
    // The same day as the app-wide cap.
    expect(rateLimitWindow(rule, new Date("2026-12-02T10:00:00Z")).end).toEqual(resetEmailDay(new Date("2026-12-02T10:00:00Z")).endsAt);
    // A rule without an offset is unchanged (15-minute windows from the epoch).
    expect(rateLimitWindow(AUTH_RATE_LIMITS.signInPerIp, new Date("2026-12-02T10:07:00Z"))).toEqual({ start: new Date("2026-12-02T10:00:00Z"), end: new Date("2026-12-02T10:15:00Z") });
    expect(IST_OFFSET_SECONDS).toBe(19_800);
  });
});

describe("I12 body ranges", () => {
  const body = (emails: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ expectedVersion: 1, emails, ...extra });
  it.each([
    [{ resetPerAddressPerDay: 1, resetPerDayApp: 0 }, true],
    [{ resetPerAddressPerDay: 10, resetPerDayApp: 100 }, true],
    [{ resetPerAddressPerDay: 0, resetPerDayApp: 50 }, false],
    [{ resetPerAddressPerDay: 11, resetPerDayApp: 50 }, false],
    [{ resetPerAddressPerDay: 3, resetPerDayApp: -1 }, false],
    [{ resetPerAddressPerDay: 3, resetPerDayApp: 101 }, false],
    [{ resetPerAddressPerDay: 2.5, resetPerDayApp: 50 }, false],
    [{ resetPerAddressPerDay: "3", resetPerDayApp: 50 }, false],
    [{ resetPerAddressPerDay: 3 }, false],
    [{ resetPerAddressPerDay: 3, resetPerDayApp: 50, perIp: 20 }, false],
  ])("emails %j → valid %s", (emails, ok) => {
    expect(UpdateSettingsBodySchema.safeParse(body(emails)).success).toBe(ok);
  });

  it("expectedVersion is required, a whole number ≥ 0; a given section must be complete (F36 sections: tests/admin-jobs-limits.test.ts)", () => {
    const emails = { resetPerAddressPerDay: 3, resetPerDayApp: 50 };
    expect(UpdateSettingsBodySchema.safeParse({ emails }).success).toBe(false);
    expect(UpdateSettingsBodySchema.safeParse({ expectedVersion: -1, emails }).success).toBe(false);
    expect(UpdateSettingsBodySchema.safeParse({ expectedVersion: 0, emails, limits: {} }).success).toBe(false);
  });
});

describe("I11/I12 are admins only", () => {
  const user = (role: "creator" | "manager" | "admin"): SessionUser => ({ id: ADMIN_ID, name: "A", email: "a@example.com", role, timezone: "Asia/Kolkata", defaultLanguage: "en", defaultVoiceGender: "female", createdAt: "2026-11-12T04:30:00.000Z" });
  const deps = (role: "creator" | "manager" | "admin"): ApiDeps => ({
    appOrigins: ["http://localhost:3230"],
    getUser: async () => user(role),
    hitRateLimit: async (rule) => ({ allowed: true, count: 1, limit: rule.limit, resetsAt: new Date(), retryAfterSeconds: 1 }),
    logError: () => undefined,
  });
  const endpoint: ApiEndpoint = { access: "admin", rateLimit: API_RATE_LIMITS.adminPerUser, handle: async () => ({ ok: true }) };

  it("a manager → 403 admin_only 'Only an admin can do this.'; a creator → 403; an admin → 200", async () => {
    const get = () => new Request("http://localhost:3230/api/v1/admin/settings");
    const manager = await handleApiRequest(get(), endpoint, deps("manager"));
    expect(manager.status).toBe(403);
    expect((await manager.json()).error).toMatchObject({ code: "FORBIDDEN", message: "Only an admin can do this.", details: { reason: "admin_only" } });
    expect((await handleApiRequest(get(), endpoint, deps("creator"))).status).toBe(403);
    expect((await handleApiRequest(get(), endpoint, deps("admin"))).status).toBe(200);
  });

  it("the route file sets access admin on both I11 and I12; the page hides the tab from managers", () => {
    const root = path.join(import.meta.dirname, "..", "apps", "web", "app");
    const route = readFileSync(path.join(root, "api", "v1", "admin", "settings", "route.ts"), "utf8");
    expect(route.match(/^\s+access: "admin",$/gm)).toHaveLength(2);
    const page = readFileSync(path.join(root, "(admin)", "admin", "page.tsx"), "utf8");
    expect(page).toContain('{ key: "settings", label: "Settings", adminOnly: true }');
    expect(page).toContain('if ((raw === "settings" || raw === "jobs") && user.role !== "admin") redirect("/admin?tab=invites");');
  });
});
