import { type Db, ObjectId, type ClientSession } from "mongodb";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { inTransaction } from "./transaction";

// The global settings document (DATABASE.md §4.17, ARCHITECTURE §8.16, API.md I11/I12). ONE document,
// `_id: "global"`. Built in F35 (founder 2026-12-02) with ONLY the `emails` section: the password-reset email
// limits. F36 adds `maintenance`, `limits`, `ceilings`, `models` and `voices` to the same document and the same
// endpoints.
// - Reading: a missing document or a missing / out-of-range field reads as its default. The callers that
//   must never fail (A7) use `readSettingsOrDefaults`: a read error gives the defaults and is logged.
// - Saving (I12, admins only): ONE transaction (the shared `inTransaction`): a conditional write on `version`
//   (expected → +1; the first save inserts version 1) + audit `settings.updated` { from, to } with only the
//   changed fields and the admin as actor. Another admin's save in between → SettingsStaleError (409
//   STALE_VERSION). Two FIRST saves at the same moment: inside transactions the second insert hits a write
//   conflict, MongoDB retries that transaction, the retry reads version 1 ≠ the expected 0 → 409 (outside a
//   transaction it would be the duplicate _id, handled the same way). Nothing changed → no write, no audit.
// No cache: A7 is rare (rate limited), so it reads the document directly; a save applies to the next request.

export const SETTINGS_COLLECTION = "settings";
export const SETTINGS_ID = "global";

export type EmailSettings = {
  /** Reset emails one email address may ask for per India day (A7; known and unknown addresses alike). */
  resetPerAddressPerDay: number;
  /** Reset emails the whole app sends per India day; 0 switches reset by email off. 100 = Resend's free daily limit. */
  resetPerDayApp: number;
};

export const EMAIL_SETTINGS_DEFAULTS: EmailSettings = { resetPerAddressPerDay: 3, resetPerDayApp: 50 };
export const EMAIL_SETTINGS_RANGES: Record<keyof EmailSettings, { min: number; max: number }> = {
  resetPerAddressPerDay: { min: 1, max: 10 },
  resetPerDayApp: { min: 0, max: 100 },
};

export const SETTINGS_MESSAGES = {
  STALE: "Settings were changed by someone else. Reload and try again.",
} as const;

export interface SettingsDocument {
  _id: string;
  version: number;
  emails?: Partial<EmailSettings>;
  updatedAt?: Date;
  updatedBy?: ObjectId | null;
}

/** The settings as the app and I11 use them. `version` 0 = never saved (all defaults). */
export type AppSettings = {
  version: number;
  emails: EmailSettings;
  updatedAt: string | null;
  updatedBy: string | null;
};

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

function inRange(key: keyof EmailSettings, value: unknown): value is number {
  const range = EMAIL_SETTINGS_RANGES[key];
  return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max;
}

/** A stored document (or none) → the settings, every missing or out-of-range field as its default. */
export function toAppSettings(doc: SettingsDocument | null): AppSettings {
  const stored = doc?.emails ?? {};
  const emails = { ...EMAIL_SETTINGS_DEFAULTS };
  for (const key of Object.keys(EMAIL_SETTINGS_DEFAULTS) as (keyof EmailSettings)[]) {
    if (inRange(key, stored[key])) emails[key] = stored[key];
  }
  return {
    version: typeof doc?.version === "number" && Number.isInteger(doc.version) && doc.version >= 0 ? doc.version : 0,
    emails,
    updatedAt: doc?.updatedAt instanceof Date ? doc.updatedAt.toISOString() : null,
    updatedBy: doc?.updatedBy instanceof ObjectId ? doc.updatedBy.toHexString() : null,
  };
}

const settings = (db: Db) => db.collection<SettingsDocument>(SETTINGS_COLLECTION);

/** I11: the settings (throws if the database can't be read). */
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

export type UpdateEmailSettingsResult = { settings: AppSettings; change: "changed" | "unchanged" };

/**
 * I12 (admins only; the API checks the role and the ranges). ONE transaction: the version check + the
 * conditional write + audit `settings.updated` { from: { emails: {…} }, to: { emails: {…} } } with only the
 * changed fields. `expectedVersion` must be the version the admin's page read.
 */
export async function updateEmailSettings(db: Db, input: { adminId: string; expectedVersion: number; emails: EmailSettings; now?: Date }): Promise<UpdateEmailSettingsResult> {
  const now = input.now ?? new Date();
  const adminId = new ObjectId(input.adminId);
  for (const key of Object.keys(EMAIL_SETTINGS_DEFAULTS) as (keyof EmailSettings)[]) {
    if (!inRange(key, input.emails[key])) throw new RangeError(`emails.${key} is out of range.`);
  }
  return inTransaction(db, async (session): Promise<UpdateEmailSettingsResult> => {
    const doc = await settings(db).findOne({ _id: SETTINGS_ID }, { session });
    const current = toAppSettings(doc);
    if (current.version !== input.expectedVersion) throw new SettingsStaleError(input.expectedVersion, current.version);
    const from: Partial<EmailSettings> = {};
    const to: Partial<EmailSettings> = {};
    for (const key of Object.keys(EMAIL_SETTINGS_DEFAULTS) as (keyof EmailSettings)[]) {
      if (current.emails[key] !== input.emails[key]) {
        from[key] = current.emails[key];
        to[key] = input.emails[key];
      }
    }
    if (Object.keys(to).length === 0) return { settings: current, change: "unchanged" };
    const version = current.version + 1;
    if (!doc) {
      try {
        await settings(db).insertOne({ _id: SETTINGS_ID, version, emails: { ...input.emails }, updatedAt: now, updatedBy: adminId }, { session });
      } catch (error) {
        // Another admin's first save won (duplicate _id; inside a transaction usually a write conflict first,
        // which withTransaction retries, and the retry then sees version 1 above).
        if ((error as { code?: unknown }).code === 11000) throw new SettingsStaleError(input.expectedVersion, input.expectedVersion + 1);
        throw error;
      }
    } else {
      const write = await settings(db).updateOne(
        { _id: SETTINGS_ID, version: doc.version },
        { $set: { "emails.resetPerAddressPerDay": input.emails.resetPerAddressPerDay, "emails.resetPerDayApp": input.emails.resetPerDayApp, version, updatedAt: now, updatedBy: adminId } },
        { session },
      );
      if (write.matchedCount !== 1) throw new SettingsStaleError(input.expectedVersion, current.version + 1);
    }
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne(
      { schemaVersion: 1, actorId: adminId, action: "settings.updated", subject: { type: "settings", id: SETTINGS_ID }, data: { from: { emails: from }, to: { emails: to } }, at: now },
      { session },
    );
    return { settings: { version, emails: { ...input.emails }, updatedAt: now.toISOString(), updatedBy: adminId.toHexString() }, change: "changed" };
  });
}

function defaultLogError(message: string, error: unknown): void {
  console.error(message, error instanceof Error ? error.message : error);
}
