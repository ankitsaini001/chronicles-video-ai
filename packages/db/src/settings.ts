import { type Db, ObjectId, type ClientSession } from "mongodb";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { inTransaction } from "./transaction";
import { APP_VOICE_CHARACTERS_PER_MONTH, USAGE_LIMITS } from "./usage";

// The global settings document (DATABASE.md §4.17, ARCHITECTURE §8.16, API.md I11/I12). ONE document,
// `_id: "global"`. Built in F35 (founder 2026-12-02) with the `emails` section (the password-reset email
// limits); F36 (founder 2026-12-04) adds `maintenance`, `limits` (per creator) and `ceilings` (for the whole
// app). Models and voices stay in `.env` (founder decision 1), so they are not here.
// - Reading: a missing document or a missing / out-of-range field reads as its default. Every default is
//   today's number (USAGE_LIMITS, APP_VOICE_CHARACTERS_PER_MONTH), so nothing changes until an admin saves.
//   The callers that must never fail (A7) use `readSettingsOrDefaults`: a read error gives the defaults and
//   is logged. Everything else uses `readSettings` (a database that can't be read fails the request anyway).
// - Saving (I12, admins only): ONE transaction (the shared `inTransaction`): a conditional write on `version`
//   (expected → +1; the first save inserts version 1) + audit `settings.updated` { from, to } with only the
//   changed fields (per section) and the admin as actor. Another admin's save in between → SettingsStaleError
//   (409 STALE_VERSION). Two FIRST saves at the same moment: inside transactions the second insert hits a
//   write conflict, MongoDB retries that transaction, the retry reads version 1 ≠ the expected 0 → 409
//   (outside a transaction it would be the duplicate _id, handled the same way). Nothing changed → no write,
//   no audit. A save may carry any of the sections; each given section is complete (all its fields), a
//   section left out keeps its saved values (F36 decision: F35 callers that send only `emails` keep working).
// No cache (founder 2026-12-04): every check reads the document by `_id` (one quick read), so a save applies
// to the next request.

export const SETTINGS_COLLECTION = "settings";
export const SETTINGS_ID = "global";

export type EmailSettings = {
  /** Reset emails one email address may ask for per India day (A7; known and unknown addresses alike). */
  resetPerAddressPerDay: number;
  /** Reset emails the whole app sends per India day; 0 switches reset by email off. 100 = Resend's free daily limit. */
  resetPerDayApp: number;
};

/** F36: maintenance mode. On → a banner for everyone and no new AI / video work (API.md 503 MAINTENANCE). */
export type MaintenanceSettings = {
  active: boolean;
  /** The admin's note for the banner (≤ 300 characters), or null for the default text. */
  message: string | null;
};

/** F36: the limits for each creator (API.md §10.1). Lowering one below today's use just means "limit reached". */
export type LimitSettings = {
  /** New videos (D8 `generate` jobs) per creator per day (their timezone). */
  videosPerUserPerDay: number;
  /** New projects (C2) per creator per day (their timezone). */
  projectsPerUserPerDay: number;
  /** AI requests per project, never reset: storyboards, changes, AI captions (`projects.planRequestCount`). */
  planRequestsPerProject: number;
  /** ElevenLabs narration characters per creator per calendar month (their timezone). */
  voiceCharactersPerUserPerMonth: number;
};

/** F36: the limits for the whole app (API.md §10.2). The voice one per UTC month, the others per India day. */
export type CeilingSettings = {
  /** ElevenLabs characters per month for everyone together (the free account has 10,000). */
  elevenLabsCharactersPerMonth: number;
  /** Gemini requests per India day for everyone together (every `providerUsage` row of Gemini counts). */
  geminiRequestsPerDay: number;
  /** Rupees per India day for everyone together (the sum of `providerUsage.estCostInr`; ₹0 on free plans). */
  spendInrPerDay: number;
};

type Range = { min: number; max: number };

export const EMAIL_SETTINGS_DEFAULTS: EmailSettings = { resetPerAddressPerDay: 3, resetPerDayApp: 50 };
export const EMAIL_SETTINGS_RANGES: Record<keyof EmailSettings, Range> = {
  resetPerAddressPerDay: { min: 1, max: 10 },
  resetPerDayApp: { min: 0, max: 100 },
};

export const MAINTENANCE_DEFAULTS: MaintenanceSettings = { active: false, message: null };
export const MAINTENANCE_MESSAGE_MAX = 300;

export const LIMIT_SETTINGS_DEFAULTS: LimitSettings = {
  videosPerUserPerDay: USAGE_LIMITS.videosPerDay,
  projectsPerUserPerDay: USAGE_LIMITS.projectsPerDay,
  planRequestsPerProject: USAGE_LIMITS.planRequestsPerProject,
  voiceCharactersPerUserPerMonth: USAGE_LIMITS.voiceCharactersPerMonth,
};
export const LIMIT_SETTINGS_RANGES: Record<keyof LimitSettings, Range> = {
  videosPerUserPerDay: { min: 0, max: 50 },
  projectsPerUserPerDay: { min: 0, max: 100 },
  planRequestsPerProject: { min: 1, max: 200 },
  voiceCharactersPerUserPerMonth: { min: 0, max: 1_000_000 },
};

export const CEILING_SETTINGS_DEFAULTS: CeilingSettings = { elevenLabsCharactersPerMonth: APP_VOICE_CHARACTERS_PER_MONTH, geminiRequestsPerDay: 400, spendInrPerDay: 100 };
export const CEILING_SETTINGS_RANGES: Record<keyof CeilingSettings, Range> = {
  elevenLabsCharactersPerMonth: { min: 0, max: 1_000_000 },
  geminiRequestsPerDay: { min: 0, max: 100_000 },
  spendInrPerDay: { min: 0, max: 100_000 },
};

/** The number sections: their defaults and ranges (whole numbers). */
const NUMBER_SECTIONS = {
  emails: { defaults: EMAIL_SETTINGS_DEFAULTS, ranges: EMAIL_SETTINGS_RANGES },
  limits: { defaults: LIMIT_SETTINGS_DEFAULTS, ranges: LIMIT_SETTINGS_RANGES },
  ceilings: { defaults: CEILING_SETTINGS_DEFAULTS, ranges: CEILING_SETTINGS_RANGES },
} as const;
type NumberSection = keyof typeof NUMBER_SECTIONS;
const NUMBER_SECTION_NAMES = Object.keys(NUMBER_SECTIONS) as NumberSection[];

export const SETTINGS_MESSAGES = {
  STALE: "Settings were changed by someone else. Reload and try again.",
} as const;

export interface SettingsDocument {
  _id: string;
  version: number;
  emails?: Partial<EmailSettings>;
  maintenance?: Partial<MaintenanceSettings>;
  limits?: Partial<LimitSettings>;
  ceilings?: Partial<CeilingSettings>;
  updatedAt?: Date;
  updatedBy?: ObjectId | null;
}

/** The settings as the app and I11 use them. `version` 0 = never saved (all defaults). */
export type AppSettings = {
  version: number;
  emails: EmailSettings;
  maintenance: MaintenanceSettings;
  limits: LimitSettings;
  ceilings: CeilingSettings;
  updatedAt: string | null;
  updatedBy: string | null;
};

/** What one I12 save may change: any of the sections, each one complete. */
export type SettingsChanges = { [K in "emails" | "maintenance" | "limits" | "ceilings"]?: AppSettings[K] | undefined };
type SectionName = keyof SettingsChanges;
const SECTION_ORDER: SectionName[] = ["maintenance", "limits", "ceilings", "emails"];

/** Another admin saved first (I12 → 409 STALE_VERSION). */
export class SettingsStaleError extends Error {
  override name = "SettingsStaleError";
  constructor(
    readonly expectedVersion: number,
    readonly currentVersion: number,
  ) {
    super(SETTINGS_MESSAGES.STALE);
  }
}

function inRange(range: Range, value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max;
}

/** A number section as stored → every missing or out-of-range field as its default. */
function readNumbers<S extends NumberSection>(section: S, stored: Record<string, unknown> | undefined): AppSettings[S] {
  const { defaults, ranges } = NUMBER_SECTIONS[section];
  const out: Record<string, number> = { ...defaults };
  for (const key of Object.keys(defaults)) {
    const value = stored?.[key];
    if (inRange((ranges as Record<string, Range>)[key]!, value)) out[key] = value;
  }
  return out as AppSettings[S];
}

/** The maintenance message as saved: trimmed, empty → null. Null for anything that isn't text ≤ 300. */
export function cleanMaintenanceMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" || text.length > MAINTENANCE_MESSAGE_MAX ? null : text;
}

/** A stored document (or none) → the settings, every missing or out-of-range field as its default. */
export function toAppSettings(doc: SettingsDocument | null): AppSettings {
  return {
    version: typeof doc?.version === "number" && Number.isInteger(doc.version) && doc.version >= 0 ? doc.version : 0,
    emails: readNumbers("emails", doc?.emails),
    maintenance: { active: doc?.maintenance?.active === true, message: cleanMaintenanceMessage(doc?.maintenance?.message) },
    limits: readNumbers("limits", doc?.limits),
    ceilings: readNumbers("ceilings", doc?.ceilings),
    updatedAt: doc?.updatedAt instanceof Date ? doc.updatedAt.toISOString() : null,
    updatedBy: doc?.updatedBy instanceof ObjectId ? doc.updatedBy.toHexString() : null,
  };
}

const settings = (db: Db) => db.collection<SettingsDocument>(SETTINGS_COLLECTION);

/** I11 and every limit check: the settings (throws if the database can't be read). */
export async function readSettings(db: Db, session?: ClientSession): Promise<AppSettings> {
  return toAppSettings(await settings(db).findOne({ _id: SETTINGS_ID }, session ? { session } : {}));
}

/** For code that must keep working (A7): a read error → the defaults, reported (never thrown). */
export async function readSettingsOrDefaults(db: Db, logError: (message: string, error: unknown) => void = defaultLogError): Promise<AppSettings> {
  try {
    return await readSettings(db);
  } catch (error) {
    logError("Settings could not be read: using the defaults.", error);
    return toAppSettings(null);
  }
}

export type UpdateSettingsResult = { settings: AppSettings; change: "changed" | "unchanged" };
/** The F35 name, kept for existing callers. */
export type UpdateEmailSettingsResult = UpdateSettingsResult;

/** Throws RangeError for a given section that is incomplete or out of range (the API checks first). */
type ValidChanges = Partial<Pick<AppSettings, SectionName>>;

function assertValid(changes: SettingsChanges): ValidChanges {
  const clean: ValidChanges = {};
  for (const name of NUMBER_SECTION_NAMES) {
    const given = changes[name] as Record<string, unknown> | undefined;
    if (!given) continue;
    const { ranges } = NUMBER_SECTIONS[name];
    for (const [key, range] of Object.entries(ranges)) {
      if (!inRange(range, given[key])) throw new RangeError(`${name}.${key} is out of range.`);
    }
    (clean as Record<string, unknown>)[name] = Object.fromEntries(Object.keys(ranges).map((key) => [key, given[key]]));
  }
  if (changes.maintenance) {
    const { active, message } = changes.maintenance;
    if (typeof active !== "boolean") throw new RangeError("maintenance.active must be true or false.");
    if (message !== null && (typeof message !== "string" || message.trim().length > MAINTENANCE_MESSAGE_MAX)) throw new RangeError("maintenance.message is too long.");
    clean.maintenance = { active, message: cleanMaintenanceMessage(message) };
  }
  return clean;
}

/**
 * I12 (admins only; the API checks the role and the ranges). ONE transaction: the version check + the
 * conditional write + audit `settings.updated` { from: { <section>: {…} }, to: { <section>: {…} } } with only
 * the changed fields of the changed sections. `expectedVersion` must be the version the admin's page read.
 */
export async function updateSettings(db: Db, input: { adminId: string; expectedVersion: number; changes: SettingsChanges; now?: Date }): Promise<UpdateSettingsResult> {
  const now = input.now ?? new Date();
  const adminId = new ObjectId(input.adminId);
  const changes = assertValid(input.changes);
  const given = SECTION_ORDER.filter((name) => changes[name] !== undefined);
  return inTransaction(db, async (session): Promise<UpdateSettingsResult> => {
    const doc = await settings(db).findOne({ _id: SETTINGS_ID }, { session });
    const current = toAppSettings(doc);
    if (current.version !== input.expectedVersion) throw new SettingsStaleError(input.expectedVersion, current.version);
    const from: Record<string, Record<string, unknown>> = {};
    const to: Record<string, Record<string, unknown>> = {};
    for (const name of given) {
      const before = current[name] as Record<string, unknown>;
      const after = changes[name] as Record<string, unknown>;
      for (const key of Object.keys(after)) {
        if (before[key] !== after[key]) {
          (from[name] ??= {})[key] = before[key];
          (to[name] ??= {})[key] = after[key];
        }
      }
    }
    if (Object.keys(to).length === 0) return { settings: current, change: "unchanged" };
    const version = current.version + 1;
    if (!doc) {
      try {
        await settings(db).insertOne({ _id: SETTINGS_ID, version, ...changes, updatedAt: now, updatedBy: adminId }, { session });
      } catch (error) {
        // Another admin's first save won (duplicate _id; inside a transaction usually a write conflict first,
        // which withTransaction retries, and the retry then sees version 1 above).
        if ((error as { code?: unknown }).code === 11000) throw new SettingsStaleError(input.expectedVersion, input.expectedVersion + 1);
        throw error;
      }
    } else {
      const set: Record<string, unknown> = { version, updatedAt: now, updatedBy: adminId };
      for (const name of given) for (const [key, value] of Object.entries(changes[name] as Record<string, unknown>)) set[`${name}.${key}`] = value;
      const write = await settings(db).updateOne({ _id: SETTINGS_ID, version: doc.version }, { $set: set }, { session });
      if (write.matchedCount !== 1) throw new SettingsStaleError(input.expectedVersion, current.version + 1);
    }
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne(
      { schemaVersion: 1, actorId: adminId, action: "settings.updated", subject: { type: "settings", id: SETTINGS_ID }, data: { from, to }, at: now },
      { session },
    );
    return { settings: { ...current, ...changes, version, updatedAt: now.toISOString(), updatedBy: adminId.toHexString() }, change: "changed" };
  });
}

/** F35: only the `emails` section (kept for existing callers and tests). */
export async function updateEmailSettings(db: Db, input: { adminId: string; expectedVersion: number; emails: EmailSettings; now?: Date }): Promise<UpdateSettingsResult> {
  return updateSettings(db, { adminId: input.adminId, expectedVersion: input.expectedVersion, changes: { emails: input.emails }, ...(input.now ? { now: input.now } : {}) });
}

function defaultLogError(message: string, error: unknown): void {
  console.error(message, error instanceof Error ? error.message : error);
}
