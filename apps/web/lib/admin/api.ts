import {
  ADMIN_PAGE,
  ADMIN_JOB_FILTERS,
  ADMIN_JOB_TYPES,
  ADMIN_USER_STATUSES,
  AdminActionError,
  CEILING_SETTINGS_RANGES,
  COST_PROVIDERS,
  EMAIL_SETTINGS_RANGES,
  InvalidAdminCursorError,
  isCostProvider,
  LIMIT_SETTINGS_RANGES,
  MAINTENANCE_MESSAGE_MAX,
  ProjectActionError,
  SUSPEND_REASON_MAX,
  USER_ROLES,
  type AdminJobFilter,
  type UsageProvider,
} from "@bytereel/db";
import { z } from "zod";
import { API_MESSAGES, ApiProblem, type ApiErrorCode } from "../api/v1";

// F34 admin request checks (API.md §14.9 I1–I6, I13–I15, I16; F35 I7, I11/I12 emails). No database here, so the tests run them
// directly. Every admin route sets `access` (`staff` = manager or admin; `admin` = admins only, I16; 403
// `admin_only` for anyone else) and uses the shared `admin` rate limit (120 per minute per person).

type Issue = { path: string; message: string };
const invalid = (issues: Issue[]) => new ApiProblem(400, "INVALID_INPUT", API_MESSAGES.INVALID_INPUT, { issues });

/** `limit` 1–100 (50) and `cursor`; each query parameter at most once; anything not listed is ignored. */
export function adminPageQuery(url: URL, extra: readonly string[] = []): { limit: number; cursor: string | null } {
  const issues: Issue[] = [];
  for (const name of ["limit", "cursor", ...extra]) if (url.searchParams.getAll(name).length > 1) issues.push({ path: name, message: "must be given once" });
  const raw = url.searchParams.get("limit");
  let limit: number = ADMIN_PAGE.defaultLimit;
  if (raw !== null) {
    limit = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > ADMIN_PAGE.maxLimit) issues.push({ path: "limit", message: `must be a whole number from 1 to ${ADMIN_PAGE.maxLimit}` });
  }
  if (issues.length) throw invalid(issues);
  const cursor = url.searchParams.get("cursor");
  return { limit, cursor: cursor === "" ? null : cursor };
}

/** A search box value: at most 254 characters. */
function searchOf(url: URL): string | null {
  const q = url.searchParams.get("q");
  if (q !== null && q.length > 254) throw invalid([{ path: "q", message: "must be at most 254 characters" }]);
  return q === null || q.trim() === "" ? null : q;
}

/** I1 query: `q` (email prefix), `limit`, `cursor`. */
export function allowlistQuery(url: URL) {
  return { ...adminPageQuery(url, ["q"]), q: searchOf(url) };
}

/** I4 query: `q` (name or email prefix), `status` (active | suspended | deleting), `limit`, `cursor`. */
export function usersQuery(url: URL) {
  const page = adminPageQuery(url, ["q", "status"]);
  const status = url.searchParams.get("status");
  if (status !== null && status !== "" && !(ADMIN_USER_STATUSES as readonly string[]).includes(status)) throw invalid([{ path: "status", message: `must be one of ${ADMIN_USER_STATUSES.join(", ")}` }]);
  return { ...page, q: searchOf(url), status: status ? (status as (typeof ADMIN_USER_STATUSES)[number]) : null };
}

/** I13/I14 query: `period` (today | month | 30d | YYYY-MM; checked by the database layer). */
export function periodQuery(url: URL): string | null {
  if (url.searchParams.getAll("period").length > 1) throw invalid([{ path: "period", message: "must be given once" }]);
  return url.searchParams.get("period");
}

/** I15 query: `provider` (required), `period`, `limit`, `cursor`. */
export function callLogQuery(url: URL): { provider: UsageProvider; period: string | null; limit: number; cursor: string | null } {
  const page = adminPageQuery(url, ["provider", "period"]);
  const provider = url.searchParams.get("provider") ?? "";
  if (!isCostProvider(provider)) throw invalid([{ path: "provider", message: `must be one of ${COST_PROVIDERS.join(", ")}` }]);
  return { ...page, provider, period: periodQuery(url) };
}

/** I2 body: `email` (≤ 254, lowercased by the server) and an optional `note` (≤ 200). */
export const AddInviteBodySchema = z.strictObject({
  email: z.string({ error: "must be text" }).max(254, { error: "must be at most 254 characters" }),
  note: z.string({ error: "must be text" }).max(200, { error: "must be at most 200 characters" }).nullable().optional(),
});

/** I6 body: `status` active | suspended; `reason` (1–200) required when suspending. */
export const SetStatusBodySchema = z
  .strictObject({
    status: z.enum(["active", "suspended"], { error: "must be active or suspended" }),
    reason: z.string({ error: "must be text" }).max(SUSPEND_REASON_MAX, { error: `must be at most ${SUSPEND_REASON_MAX} characters` }).optional(),
  })
  .refine((b) => b.status !== "suspended" || (b.reason ?? "").trim().length > 0, { error: "enter a reason", path: ["reason"] });

export type SetStatusBody = z.infer<typeof SetStatusBodySchema>;

/** I16 body: `role` creator | manager | admin, nothing else. */
export const SetRoleBodySchema = z.strictObject({
  role: z.enum(USER_ROLES, { error: `must be one of ${USER_ROLES.join(", ")}` }),
});

/** A whole number in a range, with the "must be from MIN to MAX" message. */
function wholeIn(range: { min: number; max: number }) {
  const error = `must be from ${range.min} to ${range.max}`;
  return z.number({ error: "must be a number" }).int({ error: "must be a whole number" }).min(range.min, { error }).max(range.max, { error });
}

/** A strict section of whole numbers, one field per range. */
function numberSection<K extends string>(ranges: Record<K, { min: number; max: number }>) {
  return z.strictObject(Object.fromEntries(Object.entries<{ min: number; max: number }>(ranges).map(([key, range]) => [key, wholeIn(range)])) as Record<K, ReturnType<typeof wholeIn>>);
}

/**
 * I12 body (F35: `emails`; F36: `maintenance`, `limits`, `ceilings`). `expectedVersion` = the version the page
 * read. Strict everywhere. Each section is optional (a section left out keeps its saved values, so an F35
 * caller sending only `emails` keeps working) but a section that is given must be complete; at least one
 * section. Whole numbers in range; `maintenance.message` text ≤ 300 characters or null (empty → null).
 */
export const UpdateSettingsBodySchema = z
  .strictObject({
    expectedVersion: z.number({ error: "must be a number" }).int({ error: "must be a whole number" }).min(0, { error: "must be 0 or more" }),
    emails: numberSection(EMAIL_SETTINGS_RANGES).optional(),
    maintenance: z
      .strictObject({
        active: z.boolean({ error: "must be true or false" }),
        message: z.string({ error: "must be text" }).max(MAINTENANCE_MESSAGE_MAX, { error: `must be at most ${MAINTENANCE_MESSAGE_MAX} characters` }).nullable(),
      })
      .optional(),
    limits: numberSection(LIMIT_SETTINGS_RANGES).optional(),
    ceilings: numberSection(CEILING_SETTINGS_RANGES).optional(),
  })
  .refine((b) => b.emails !== undefined || b.maintenance !== undefined || b.limits !== undefined || b.ceilings !== undefined, { error: "give at least one section (emails, maintenance, limits, ceilings)", path: ["emails"] });

export type UpdateSettingsBody = z.infer<typeof UpdateSettingsBodySchema>;

/**
 * I8 query (F36): `filter` failed (default) | stuck | recent, `type` (a job type, optional), `limit`, `cursor`.
 */
export function jobsQuery(url: URL): { filter: AdminJobFilter; type: (typeof ADMIN_JOB_TYPES)[number] | null; limit: number; cursor: string | null } {
  const page = adminPageQuery(url, ["filter", "type"]);
  const filter = url.searchParams.get("filter") ?? "failed";
  const type = url.searchParams.get("type");
  const issues: Issue[] = [];
  if (!(ADMIN_JOB_FILTERS as readonly string[]).includes(filter)) issues.push({ path: "filter", message: `must be one of ${ADMIN_JOB_FILTERS.join(", ")}` });
  if (type !== null && type !== "" && !(ADMIN_JOB_TYPES as readonly string[]).includes(type)) issues.push({ path: "type", message: `must be one of ${ADMIN_JOB_TYPES.join(", ")}` });
  if (issues.length) throw invalid(issues);
  return { ...page, filter: filter as AdminJobFilter, type: type ? (type as (typeof ADMIN_JOB_TYPES)[number]) : null };
}

/** An empty body (`{}`); any field is refused. I7 (F35) and I9 (F36). */
export const EmptyBodySchema = z.strictObject({});

/**
 * I9 (review N10): the retry functions speak to the creator ("This project changed in another tab,
 * refresh."). When the admin's Retry loses a race with the creator (or another admin), the same code
 * with a message in admin words.
 */
export const ADMIN_RETRY_RACE = {
  STALE_VERSION: "This project changed while you were retrying it (the creator may have just done something). Refresh the list and try again.",
  JOB_ALREADY_RUNNING: "This project already has a job running (the creator or another admin may have just started it). Refresh the list.",
} as const;

export function adminRetryError(error: unknown): unknown {
  if (error instanceof ProjectActionError && (error.code === "STALE_VERSION" || error.code === "JOB_ALREADY_RUNNING")) {
    return new ProjectActionError(error.code, ADMIN_RETRY_RACE[error.code], error.details);
  }
  return error;
}

const STATUS: Record<AdminActionError["code"], number> = { NOT_FOUND: 404, ALREADY_EXISTS: 409, INVALID_STATE: 409, INVALID_INPUT: 400 };

/** A refused admin action or a bad cursor → its documented API error. Anything else is rethrown. */
export function toAdminProblem(error: unknown): never {
  if (error instanceof AdminActionError) throw new ApiProblem(STATUS[error.code], error.code as ApiErrorCode, error.message, error.details);
  if (error instanceof InvalidAdminCursorError) throw invalid([{ path: "cursor", message: "invalid cursor" }]);
  throw error;
}
