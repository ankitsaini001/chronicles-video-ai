import { ObjectId } from "mongodb";

// F34 admin: pieces shared by the invite list, the users list and the API-cost pages (API.md §14.9):
// the refusal type, list paging (limit 1–100, default 50, opaque cursors) and India-time periods.

/** A refused admin action, mapped to its API error by the web app. */
export class AdminActionError extends Error {
  override name = "AdminActionError";
  constructor(
    readonly code: "NOT_FOUND" | "ALREADY_EXISTS" | "INVALID_STATE" | "INVALID_INPUT",
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** A tampered, foreign or stale list cursor (400 INVALID_INPUT). */
export class InvalidAdminCursorError extends Error {
  override name = "InvalidAdminCursorError";
  constructor() {
    super("The list cursor is invalid. Reload the list.");
  }
}

/** Admin lists: `limit` 1–100, default 50 (API.md §14.9). */
export const ADMIN_PAGE = { defaultLimit: 50, maxLimit: 100 } as const;

const HEX = /^[0-9a-f]{24}$/;

/** True for a 24-character lowercase hex id. */
export function isObjectIdHex(value: string): boolean {
  return HEX.test(value);
}

export function toObjectId(id: string | ObjectId, notFound: string): ObjectId {
  if (id instanceof ObjectId) return id;
  if (!HEX.test(id)) throw new AdminActionError("NOT_FOUND", notFound);
  return new ObjectId(id);
}

/**
 * An opaque cursor for a list sorted by a date desc then `_id` desc: base64url of
 * `{ k: <list>, a: <ISO date>, i: <id hex>, f: <filter fingerprint> }`. The list name and the filter are
 * part of it, so a cursor can't be reused with another list or another search.
 */
export function encodeAdminCursor(list: string, filter: string, at: Date, id: ObjectId): string {
  return Buffer.from(JSON.stringify({ k: list, a: at.toISOString(), i: id.toHexString(), f: filter }), "utf8").toString("base64url");
}

export function decodeAdminCursor(cursor: string, list: string, filter: string): { at: Date; id: ObjectId } {
  if (!/^[A-Za-z0-9_-]{1,600}$/.test(cursor)) throw new InvalidAdminCursorError();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidAdminCursorError();
  }
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  if (!record || Object.keys(record).sort().join() !== "a,f,i,k" || record.k !== list || record.f !== filter) throw new InvalidAdminCursorError();
  const { a, i } = record;
  const at = typeof a === "string" ? new Date(a) : null;
  if (!at || Number.isNaN(at.getTime()) || at.toISOString() !== a || typeof i !== "string" || !HEX.test(i)) throw new InvalidAdminCursorError();
  return { at, id: new ObjectId(i) };
}

/** The filter for "after this cursor" in a `{ <field>: -1, _id: -1 }` sort. */
export function afterCursor(field: string, after: { at: Date; id: ObjectId }): Record<string, unknown> {
  return { $or: [{ [field]: { $lt: after.at } }, { [field]: after.at, _id: { $lt: after.id } }] };
}

/** Escape text for a MongoDB regular expression (search boxes are prefix searches). */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

// ---------- India time ----------

export const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
export const DAY_MS = 86_400_000;

/** The IST calendar month of an instant as `YYYY-MM`. */
export function istMonthKey(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 7);
}

/** Start (inclusive) and end (exclusive) of an IST calendar month `YYYY-MM`. */
export function istMonthRange(month: string): { from: Date; to: Date } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return { from: new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS), to: new Date(Date.UTC(y, m, 1) - IST_OFFSET_MS) };
}

/** Start of the IST day of an instant. */
export function istDayStart(at: Date): Date {
  const shifted = at.getTime() + IST_OFFSET_MS;
  return new Date(shifted - (shifted % DAY_MS) - IST_OFFSET_MS);
}
