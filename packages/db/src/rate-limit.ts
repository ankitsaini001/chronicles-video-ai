import { createHash } from "node:crypto";
import type { Db } from "mongodb";
import { BRAINSTORM_LIMITS } from "./idea-text";

// "Too many attempts" counters (docs/DATABASE.md §4.6, Q13; docs/API.md §3.7).
// One collection for every limit. Each attempt does one atomic "add 1, create if missing" on the
// counter for the current FIXED window (e.g. 04:30:00–04:45:00). A new window gets a new document,
// so old counters are simply never read again, and the TTL index on `expiresAt` deletes them.
// No raw IP address or email is stored: only a SHA-256 hash of it.
// Better Auth's own limiter is off (it counts in server memory, which is useless on Vercel).

export const RATE_LIMITS_COLLECTION = "rateLimits";

export interface RateLimitRule {
  /** Short name, part of the counter id (e.g. "signup-ip"). Letters, digits and "-" only. */
  name: string;
  /** Attempts allowed per window. */
  limit: number;
  /** Window length in seconds. */
  windowSeconds: number;
  /**
   * Optional: shifts where the fixed windows start, in seconds (F35 review S1). A day-long window with
   * `offsetSeconds: IST_OFFSET_SECONDS` runs from midnight to midnight India time instead of UTC. Default 0.
   */
  offsetSeconds?: number;
}

/** India Standard Time is UTC + 5:30, all year. */
export const IST_OFFSET_SECONDS = (5 * 60 + 30) * 60;

/** The auth limits from API.md §3.7. The A5 limit came with F33; A6 and A7 with F35. */
export const AUTH_RATE_LIMITS = {
  /** A1 sign-up: 5 requests per 15 minutes per IP address. */
  signUpPerIp: { name: "signup-ip", limit: 5, windowSeconds: 15 * 60 },
  /** A2 sign-in: 5 attempts per 15 minutes per IP address. */
  signInPerIp: { name: "signin-ip", limit: 5, windowSeconds: 15 * 60 },
  /** A2 sign-in: 5 attempts per 15 minutes per (lowercased) email. Checked as well as the IP. */
  signInPerEmail: { name: "signin-email", limit: 5, windowSeconds: 15 * 60 },
  /** A4 get-session: 120 requests per minute per IP address. */
  getSessionPerIp: { name: "session-ip", limit: 120, windowSeconds: 60 },
  /** A5 change password: 5 attempts per 15 minutes per signed-in user (F33). */
  changePasswordPerUser: { name: "change-password-user", limit: 5, windowSeconds: 15 * 60 },
  /** A6 set a new password with a reset link: 5 attempts per 15 minutes per IP address (F35). */
  resetPasswordPerIp: { name: "reset-password-ip", limit: 5, windowSeconds: 15 * 60 },
  /** A7 ask for a reset email: 10 per hour per IP address (F35). */
  resetEmailPerIp: { name: "reset-email-ip", limit: 10, windowSeconds: 60 * 60 },
  /**
   * A7 ask for a reset email: per (lowercased) email, known or not, per India day (midnight to midnight IST,
   * the same day as the app-wide cap; F35, founder 2026-12-02, review S1). `limit` here is only the default:
   * the route uses the admin's setting (settings.emails.resetPerAddressPerDay, 1–10). Stored hashed, like every
   * counter. Its own name, so counters of the earlier 1-hour and 24-hour rules can never share an id with it.
   */
  resetEmailPerEmail: { name: "reset-email-email-day", limit: 3, windowSeconds: 24 * 60 * 60, offsetSeconds: IST_OFFSET_SECONDS },
} as const satisfies Record<string, RateLimitRule>;

/** The /api/v1 limits from API.md §10.3, per signed-in user. More arrive with each endpoint. */
export const API_RATE_LIMITS = {
  /** "Other reads (GET)": 300 requests per minute per user, shared by all plain GET endpoints. */
  readsPerUser: { name: "v1-read-user", limit: 300, windowSeconds: 60 },
  /** C2 create project: 10 per hour per user (plus the 5 projects/day quota). */
  createProjectPerUser: { name: "create-project", limit: 10, windowSeconds: 60 * 60 },
  /** C7 brainstorm: 10 per hour per user (plus 30 per day, USAGE_LIMITS.brainstormsPerDay; F14). */
  brainstormPerUser: { name: "brainstorm", limit: BRAINSTORM_LIMITS.perHour, windowSeconds: 60 * 60 },
  /** "Polling reads" C6 project status and E1 job status (later H4): 120 per minute, one shared counter (F15). */
  pollPerUser: { name: "v1-poll-user", limit: 120, windowSeconds: 60 },
  /** C4 edit idea (later rename, D3, D4, D7): 60 per minute (F15). */
  editProjectPerUser: { name: "edit-project", limit: 60, windowSeconds: 60 },
  /** D5 revision request: 20 per hour (F18). */
  revisionPerUser: { name: "revision", limit: 20, windowSeconds: 60 * 60 },
  /** D8 approve storyboard: 10 per hour (F20). */
  approvePerUser: { name: "approve-storyboard", limit: 10, windowSeconds: 60 * 60 },
  /** F4 caption fixes: 10 per hour, its own counter (F25). */
  captionFixesPerUser: { name: "caption-fixes", limit: 10, windowSeconds: 60 * 60 },
  /** E2 retry (later E3 cancel): 30 per hour, one shared counter (F15). */
  jobActionsPerUser: { name: "job-actions", limit: 30, windowSeconds: 60 * 60 },
  /** G2 start connecting Instagram: 10 per hour (F28). */
  instagramConnectPerUser: { name: "instagram-connect", limit: 10, windowSeconds: 60 * 60 },
  /** G3 the Instagram callback: 20 per hour, counted after the state check, before any call to Instagram (F28 review). */
  instagramCallbackPerUser: { name: "instagram-callback", limit: 20, windowSeconds: 60 * 60 },
  /** G4 disconnect Instagram: 30 per hour (F28; API.md §10.3 "other writes"). */
  instagramDisconnectPerUser: { name: "instagram-disconnect", limit: 30, windowSeconds: 60 * 60 },
  /** H1 AI caption suggestions: 10 per hour (F29; plus the project's 20 AI requests). */
  captionSuggestionsPerUser: { name: "caption-suggestions", limit: 10, windowSeconds: 60 * 60 },
  /** H7 save the caption draft (autosave while typing, ~1.5 s after the last key): 60 per minute (F29). */
  captionDraftPerUser: { name: "caption-draft", limit: 60, windowSeconds: 60 },
  /** H2 publish / schedule, H5 cancel, H6 retry: 10 per hour, one shared counter (F30). */
  publishPerUser: { name: "publish", limit: 10, windowSeconds: 60 * 60 },
  /** B6 mark notifications read: 30 per minute, its own counter (F32; API.md §10.3 "B2, B3, B6"). */
  markNotificationsReadPerUser: { name: "notifications-read", limit: 30, windowSeconds: 60 },
  /** B2 update name and defaults: 30 per minute (F33). */
  updateMePerUser: { name: "me-update", limit: 30, windowSeconds: 60 },
  /** B3 delete account: 3 per hour, counted also when the password is wrong (F33). */
  deleteAccountPerUser: { name: "delete-account", limit: 3, windowSeconds: 60 * 60 },
  /** F34 every /api/v1/admin/* endpoint (reads and changes): 120 per minute per admin, one shared counter. */
  adminPerUser: { name: "admin", limit: 120, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitRule>;

export interface RateLimitDocument {
  /** `<rule>:sha256:<hash of the subject>:<window start, ISO>` */
  _id: string;
  count: number;
  /** End of the window. The TTL index deletes the counter soon after. */
  expiresAt: Date;
}

export interface RateLimitResult {
  /** False once this attempt is over the limit. */
  allowed: boolean;
  /** Attempts in this window, including this one. */
  count: number;
  limit: number;
  /** When the window ends. */
  resetsAt: Date;
  /** Whole seconds until the window ends (at least 1), for the Retry-After header. */
  retryAfterSeconds: number;
}

/** SHA-256 of the subject (IP address, lowercased email or user id), as lowercase hex. */
export function hashRateLimitSubject(subject: string): string {
  return createHash("sha256").update(subject, "utf8").digest("hex");
}

/** The fixed window that `now` falls into (shifted by the rule's `offsetSeconds`, if any). */
export function rateLimitWindow(rule: RateLimitRule, now: Date): { start: Date; end: Date } {
  const length = rule.windowSeconds * 1000;
  const offset = (rule.offsetSeconds ?? 0) * 1000;
  const start = Math.floor((now.getTime() + offset) / length) * length - offset;
  return { start: new Date(start), end: new Date(start + length) };
}

/** The counter id for this rule, subject and window. */
export function rateLimitId(rule: RateLimitRule, subject: string, now: Date): string {
  return `${rule.name}:sha256:${hashRateLimitSubject(subject)}:${rateLimitWindow(rule, now).start.toISOString()}`;
}

/**
 * Count one attempt and say whether it is still within the limit. Every call counts, also the ones
 * that end up refused, so hammering the endpoint never resets the window.
 */
export async function hitRateLimit(db: Db, rule: RateLimitRule, subject: string, now: Date = new Date()): Promise<RateLimitResult> {
  const { end } = rateLimitWindow(rule, now);
  const _id = rateLimitId(rule, subject, now);
  const collection = db.collection<RateLimitDocument>(RATE_LIMITS_COLLECTION);
  const increment = () =>
    collection.findOneAndUpdate({ _id }, { $inc: { count: 1 }, $setOnInsert: { expiresAt: end } }, { upsert: true, returnDocument: "after" });

  let doc: RateLimitDocument | null;
  try {
    doc = await increment();
  } catch (error) {
    // Two first attempts at the same moment: both try to create the counter and MongoDB refuses
    // the second (duplicate _id, E11000). The counter exists now, so adding 1 again works.
    if ((error as { code?: unknown }).code !== 11000) throw error;
    doc = await increment();
  }
  const count = doc?.count ?? 1;
  return {
    allowed: count <= rule.limit,
    count,
    limit: rule.limit,
    resetsAt: end,
    retryAfterSeconds: Math.max(1, Math.ceil((end.getTime() - now.getTime()) / 1000)),
  };
}
