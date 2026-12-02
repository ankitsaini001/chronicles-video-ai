import { ADMIN_PAGE, ADMIN_USER_STATUSES, AdminActionError, COST_PROVIDERS, EMAIL_SETTINGS_RANGES, InvalidAdminCursorError, isCostProvider, SUSPEND_REASON_MAX, USER_ROLES, type UsageProvider } from "@bytereel/db";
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

/**
 * I12 body (F35: only the `emails` section; F36 adds maintenance, limits, ceilings, models and voices as more
 * sections). `expectedVersion` = the version the page read. Whole numbers in range, nothing else.
 */
export const UpdateSettingsBodySchema = z.strictObject({
  expectedVersion: z.number({ error: "must be a number" }).int({ error: "must be a whole number" }).min(0, { error: "must be 0 or more" }),
  emails: z.strictObject({
    resetPerAddressPerDay: z
      .number({ error: "must be a number" })
      .int({ error: "must be a whole number" })
      .min(EMAIL_SETTINGS_RANGES.resetPerAddressPerDay.min, { error: `must be from ${EMAIL_SETTINGS_RANGES.resetPerAddressPerDay.min} to ${EMAIL_SETTINGS_RANGES.resetPerAddressPerDay.max}` })
      .max(EMAIL_SETTINGS_RANGES.resetPerAddressPerDay.max, { error: `must be from ${EMAIL_SETTINGS_RANGES.resetPerAddressPerDay.min} to ${EMAIL_SETTINGS_RANGES.resetPerAddressPerDay.max}` }),
    resetPerDayApp: z
      .number({ error: "must be a number" })
      .int({ error: "must be a whole number" })
      .min(EMAIL_SETTINGS_RANGES.resetPerDayApp.min, { error: `must be from ${EMAIL_SETTINGS_RANGES.resetPerDayApp.min} to ${EMAIL_SETTINGS_RANGES.resetPerDayApp.max}` })
      .max(EMAIL_SETTINGS_RANGES.resetPerDayApp.max, { error: `must be from ${EMAIL_SETTINGS_RANGES.resetPerDayApp.min} to ${EMAIL_SETTINGS_RANGES.resetPerDayApp.max}` }),
  }),
});

export type UpdateSettingsBody = z.infer<typeof UpdateSettingsBodySchema>;

/** I7 body (F35): nothing (`{}`); any field is refused. */
export const CreateResetLinkBodySchema = z.strictObject({});

const STATUS: Record<AdminActionError["code"], number> = { NOT_FOUND: 404, ALREADY_EXISTS: 409, INVALID_STATE: 409, INVALID_INPUT: 400 };

/** A refused admin action or a bad cursor → its documented API error. Anything else is rethrown. */
export function toAdminProblem(error: unknown): never {
  if (error instanceof AdminActionError) throw new ApiProblem(STATUS[error.code], error.code as ApiErrorCode, error.message, error.details);
  if (error instanceof InvalidAdminCursorError) throw invalid([{ path: "cursor", message: "invalid cursor" }]);
  throw error;
}
