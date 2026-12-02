import { isResetTokenShape, normalizeEmail, type LoginLock, type RateLimitResult } from "@bytereel/db";
import { findAllowedAuthEndpoint } from "./endpoints";
import { AUTH_MESSAGES, SIGN_IN_LIMITS, SIGN_UP_LIMITS } from "./messages";

// The /api/auth/* gatekeeper (docs/API.md §3). Every request passes these checks, in this order,
// before Better Auth sees it:
//   1. only the 7 documented endpoints (anything else: 404)
//   2. POST/PUT/PATCH/DELETE: Origin must be the app's own address (§3.6), and the body JSON
//   3. sign-up (A1): 5 requests per 15 minutes per IP (§3.7), then a strict body check
//      (name, email, password only; role/status/anything else: 400)
//   4. sign-in (A2): 5 per 15 minutes per IP, strict body (email, password, optional rememberMe
//      which is dropped), 5 per 15 minutes per email, account lock (10 wrong passwords in a row →
//      15 minutes), then Better Auth checks the password. Wrong email or wrong password get the
//      same 401; a lock gets the same 429 as the rate limits (no hint that the email exists).
//   5. get-session (A4): 120 per minute per IP
//   6. change-password (A5, F33): signed in, 5 per 15 minutes per user, strict body (currentPassword,
//      newPassword 8–128, optional revokeOtherSessions which is FORCED to true: every other session
//      is logged out), Better Auth's wrong-password answer gets our plain words
//   7. request-password-reset (A7, F35, answered HERE, never by Better Auth): email switched on (else 503
//      EMAIL_NOT_CONFIGURED), the admin's email settings read (Admin → Settings; a daily limit of 0 = switched
//      off: 503 EMAIL_RESET_OFF), 10 per hour per IP, strict body { email }, the per-address limit per India
//      day (setting, default 3; known or not), the app-wide daily limit (setting, default 50; 429
//      RESET_EMAIL_DAILY_LIMIT), then ALWAYS the same 200 { status: true }. The after-task reads the daily
//      limit again when it reserves its place, so a limit changed meanwhile (e.g. to 0) still counts.
//      Looking the email up and sending happen after the answer (`sendResetEmailLater`, Next's after()), so
//      neither the answer nor its timing tells whether the email has an account.
//   8. reset-password (A6, F35, answered HERE): 5 per 15 minutes per IP, strict body { token, newPassword
//      8–128 }, then one transaction (resetPassword): link deleted (one-time), password set, every session
//      deleted, login lock cleared, audit. A wrong, used or expired link → 400 INVALID_TOKEN.
// Error bodies use Better Auth's shape { code, message } so the forms handle one shape.

export interface AuthHandlerDeps {
  /** Origins allowed to send mutating requests (the app's own). */
  appOrigins: readonly string[];
  /** Hands the request to Better Auth. */
  forward: (request: Request) => Promise<Response>;
  /** Counts one sign-up attempt for this IP address. */
  hitSignUpLimit: (ip: string) => Promise<RateLimitResult>;
  /** Counts one sign-in attempt for this IP address. */
  hitSignInIpLimit: (ip: string) => Promise<RateLimitResult>;
  /** Counts one sign-in attempt for this (lowercased) email. */
  hitSignInEmailLimit: (email: string) => Promise<RateLimitResult>;
  /** Counts one get-session request for this IP address. */
  hitGetSessionLimit: (ip: string) => Promise<RateLimitResult>;
  /** F33 A5: the signed-in (active) user's id for this request, or null. */
  getSessionUserId: (request: Request) => Promise<string | null>;
  /** F33 A5: counts one change-password attempt for this user. */
  hitChangePasswordLimit: (userId: string) => Promise<RateLimitResult>;
  /** F35 A7 (ask for a reset email) and A6 (set the new password). */
  passwordReset: {
    /** Is sending switched on (RESEND_API_KEY, or the local outbox)? */
    emailConfigured: () => boolean;
    hitEmailIpLimit: (ip: string) => Promise<RateLimitResult>;
    /** The admin's email limits (Admin → Settings; defaults when unset or unreadable). Read on every A7 request. */
    emailSettings: () => Promise<{ resetPerAddressPerDay: number; resetPerDayApp: number }>;
    /** Per (lowercased) email, known or not, per India day, with this limit; the counter stores only its hash. */
    hitEmailLimit: (email: string, limit: number) => Promise<RateLimitResult>;
    /** Reset emails sent today (India day) and when that day ends. */
    sentToday: () => Promise<{ sent: number; endsAt: Date }>;
    /** Look the email up and send AFTER the answer (Next's after()); it reads the daily limit again then. Never awaited here. */
    sendResetEmailLater: (email: string) => void;
    hitResetIpLimit: (ip: string) => Promise<RateLimitResult>;
    /** The A6 transaction. False: unknown, used or expired link, or an account that can't reset. */
    resetPassword: (token: string, newPassword: string) => Promise<boolean>;
  };
  /** The account lock counters on `user` (packages/db login-guard). */
  loginGuard: {
    getLock: (email: string) => Promise<LoginLock>;
    recordFailure: (email: string) => Promise<unknown>;
    recordSuccess: (email: string) => Promise<void>;
  };
  /** Where to report a failed counter update (default: console.error). Never given the email. */
  logError?: (message: string, error: unknown) => void;
  /** True only on Vercel, which overwrites X-Forwarded-For with the real caller's address. */
  trustForwardedFor: boolean;
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** API.md §2: max 64 KB per JSON request. */
export const MAX_BODY_BYTES = 64 * 1024;

export async function handleAuthRequest(request: Request, deps: AuthHandlerDeps): Promise<Response> {
  const url = new URL(request.url);
  const endpoint = findAllowedAuthEndpoint(request.method, url.pathname);
  if (!endpoint) return authError(404, "NOT_FOUND", "Not found.");

  if (MUTATING.has(request.method)) {
    if (!isSameOrigin(request.headers, deps.appOrigins)) return authError(403, "FORBIDDEN_ORIGIN", AUTH_MESSAGES.FORBIDDEN_ORIGIN);
    if (!isJson(request.headers)) return authError(400, "INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  }

  if (endpoint.id === "A1") return signUp(request, deps);
  if (endpoint.id === "A2") return signIn(request, deps);
  if (endpoint.id === "A5") return changePassword(request, deps);
  // F35: answered here, never forwarded (Better Auth's own versions are disabled).
  if (endpoint.id === "A7") return requestPasswordReset(request, deps);
  if (endpoint.id === "A6") return resetPassword(request, deps);
  if (endpoint.id === "A4") {
    const limit = await deps.hitGetSessionLimit(clientIp(request.headers, deps.trustForwardedFor));
    if (!limit.allowed) return tooManyAttempts(limit.retryAfterSeconds);
  }
  return deps.forward(request);
}

/** A1 sign-up. */
async function signUp(request: Request, deps: AuthHandlerDeps): Promise<Response> {
  const limit = await deps.hitSignUpLimit(clientIp(request.headers, deps.trustForwardedFor));
  if (!limit.allowed) return tooManyAttempts(limit.retryAfterSeconds);

  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  const checked = checkSignUpBody(body.value);
  if (!checked.ok) return authError(checked.status, checked.code, checked.message);

  // Better Auth gets only the cleaned fields.
  return renameSignUpErrors(await deps.forward(withJsonBody(request, checked.value)));
}

/** A2 sign-in. */
async function signIn(request: Request, deps: AuthHandlerDeps): Promise<Response> {
  const ipLimit = await deps.hitSignInIpLimit(clientIp(request.headers, deps.trustForwardedFor));
  if (!ipLimit.allowed) return tooManyAttempts(ipLimit.retryAfterSeconds);

  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  const checked = checkSignInBody(body.value);
  if (!checked.ok) return authError(checked.status, checked.code, checked.message);
  const { email } = checked.value;

  const emailLimit = await deps.hitSignInEmailLimit(email);
  if (!emailLimit.allowed) return tooManyAttempts(emailLimit.retryAfterSeconds);
  const lock = await deps.loginGuard.getLock(email);
  if (lock.locked) return tooManyAttempts(lock.retryAfterSeconds);

  // Better Auth gets only email + password (rememberMe dropped: sessions are always 30 days).
  const response = await deps.forward(withJsonBody(request, checked.value));
  const logError = deps.logError ?? defaultLogError;

  if (response.ok) {
    // Logged in. A failed counter reset must not undo a working login, so it is only reported.
    await deps.loginGuard.recordSuccess(email).catch((error: unknown) => logError("Log in: could not reset the failed-login counter.", error));
    return response;
  }
  if (response.status === 401 && (await errorCodeOf(response)) === "INVALID_EMAIL_OR_PASSWORD") {
    // Wrong email or wrong password: one answer for both. Counts towards the lock (if the account exists).
    await deps.loginGuard.recordFailure(email).catch((error: unknown) => logError("Log in: could not count a failed login.", error));
    return authError(401, "INVALID_EMAIL_OR_PASSWORD", AUTH_MESSAGES.INVALID_EMAIL_OR_PASSWORD);
  }
  // e.g. 403 ACCOUNT_SUSPENDED (correct password, account not active): neither a failure nor a success.
  return response;
}

/** A5 change password (F33). */
async function changePassword(request: Request, deps: AuthHandlerDeps): Promise<Response> {
  const userId = await deps.getSessionUserId(request);
  if (!userId) return authError(401, "UNAUTHORIZED", "Please log in again.");
  const limit = await deps.hitChangePasswordLimit(userId);
  if (!limit.allowed) return tooManyAttempts(limit.retryAfterSeconds);

  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  const checked = checkChangePasswordBody(body.value);
  if (!checked.ok) return authError(checked.status, checked.code, checked.message);

  // revokeOtherSessions is always true (ARCHITECTURE §10.1): the other browsers are logged out.
  const response = await deps.forward(withJsonBody(request, { ...checked.value, revokeOtherSessions: true }));
  if (response.ok) return response;
  if (response.status === 400 && (await errorCodeOf(response)) === "INVALID_PASSWORD") return authError(400, "INVALID_PASSWORD", AUTH_MESSAGES.INVALID_PASSWORD);
  return response;
}

/** A7 ask for a reset email (F35). The same 200 for every valid email: nothing here depends on whether it has an account. */
async function requestPasswordReset(request: Request, deps: AuthHandlerDeps): Promise<Response> {
  const reset = deps.passwordReset;
  if (!reset.emailConfigured()) return authError(503, "EMAIL_NOT_CONFIGURED", AUTH_MESSAGES.EMAIL_NOT_CONFIGURED);
  const limits = await reset.emailSettings();
  if (limits.resetPerDayApp <= 0) return authError(503, "EMAIL_RESET_OFF", AUTH_MESSAGES.EMAIL_RESET_OFF);
  const ipLimit = await reset.hitEmailIpLimit(clientIp(request.headers, deps.trustForwardedFor));
  if (!ipLimit.allowed) return tooManyResetRequests(ipLimit.retryAfterSeconds);

  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  const checked = checkResetRequestBody(body.value);
  if (!checked.ok) return authError(checked.status, checked.code, checked.message);
  const { email } = checked.value;

  const emailLimit = await reset.hitEmailLimit(email, limits.resetPerAddressPerDay);
  if (!emailLimit.allowed) return authError(429, "TOO_MANY_ATTEMPTS", AUTH_MESSAGES.TOO_MANY_RESET_REQUESTS_EMAIL, { "Retry-After": String(emailLimit.retryAfterSeconds) });
  const today = await reset.sentToday();
  // A limit lowered below today's count stops the emails for the rest of the day.
  if (today.sent >= limits.resetPerDayApp) {
    const retryAfter = Math.max(1, Math.ceil((today.endsAt.getTime() - Date.now()) / 1000));
    return authError(429, "RESET_EMAIL_DAILY_LIMIT", AUTH_MESSAGES.RESET_EMAIL_DAILY_LIMIT, { "Retry-After": String(retryAfter) });
  }
  reset.sendResetEmailLater(email);
  return Response.json({ status: true }, { status: 200, headers: { "Cache-Control": "no-store" } });
}

/** A6 set a new password with a reset link (F35). */
async function resetPassword(request: Request, deps: AuthHandlerDeps): Promise<Response> {
  const limit = await deps.passwordReset.hitResetIpLimit(clientIp(request.headers, deps.trustForwardedFor));
  if (!limit.allowed) return tooManyAttempts(limit.retryAfterSeconds);

  const body = await readJsonBody(request);
  if (body instanceof Response) return body;
  const checked = checkResetPasswordBody(body.value);
  if (!checked.ok) return authError(checked.status, checked.code, checked.message);

  const done = await deps.passwordReset.resetPassword(checked.value.token, checked.value.newPassword);
  if (!done) return authError(400, "INVALID_TOKEN", AUTH_MESSAGES.INVALID_TOKEN);
  return Response.json({ status: true }, { status: 200, headers: { "Cache-Control": "no-store" } });
}

type CheckedBody<T> = { ok: true; value: T } | { ok: false; status: 400; code: string; message: string };

/** A7 body: exactly `email` (valid, ≤ 254, lowercased). */
export function checkResetRequestBody(body: unknown): CheckedBody<{ email: string }> {
  const fail = (code: string, message: string): CheckedBody<{ email: string }> => ({ ok: false, status: 400, code, message });
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter((k) => k !== "email");
  if (extra.length > 0) return fail("INVALID_INPUT", `These fields can't be sent: ${extra.slice(0, 5).join(", ")}.`);
  const email = normalizeEmail(typeof record.email === "string" ? record.email : "");
  if (!email.ok) return fail("INVALID_EMAIL", AUTH_MESSAGES.INVALID_EMAIL);
  return { ok: true, value: { email: email.email } };
}

/** A6 body: exactly `token` (43 characters of base64url, else INVALID_TOKEN) and `newPassword` (8–128). */
export function checkResetPasswordBody(body: unknown): CheckedBody<{ token: string; newPassword: string }> {
  const fail = (code: string, message: string): CheckedBody<{ token: string; newPassword: string }> => ({ ok: false, status: 400, code, message });
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter((k) => k !== "token" && k !== "newPassword");
  if (extra.length > 0) return fail("INVALID_INPUT", `These fields can't be sent: ${extra.slice(0, 5).join(", ")}.`);
  if (typeof record.token !== "string") return fail("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  if (!isResetTokenShape(record.token)) return fail("INVALID_TOKEN", AUTH_MESSAGES.INVALID_TOKEN);
  const next = record.newPassword;
  if (typeof next !== "string") return fail("INVALID_INPUT", AUTH_MESSAGES.PASSWORD_LENGTH);
  if (next.length < SIGN_UP_LIMITS.passwordMin) return fail("PASSWORD_TOO_SHORT", AUTH_MESSAGES.PASSWORD_LENGTH);
  if (next.length > SIGN_UP_LIMITS.passwordMax) return fail("PASSWORD_TOO_LONG", AUTH_MESSAGES.PASSWORD_LENGTH);
  return { ok: true, value: { token: record.token, newPassword: next } };
}

function tooManyResetRequests(retryAfterSeconds: number): Response {
  return authError(429, "TOO_MANY_ATTEMPTS", AUTH_MESSAGES.TOO_MANY_RESET_REQUESTS, { "Retry-After": String(retryAfterSeconds) });
}

export type ChangePasswordBody = { currentPassword: string; newPassword: string };
type CheckedChangePassword = { ok: true; value: ChangePasswordBody } | { ok: false; status: 400; code: string; message: string };

const CHANGE_PASSWORD_KEYS = new Set(["currentPassword", "newPassword", "revokeOtherSessions"]);

/**
 * API.md A5 body: currentPassword (1–128), newPassword (8–128), optional revokeOtherSessions (a boolean,
 * ignored: the server always revokes). Any other field is refused.
 */
export function checkChangePasswordBody(body: unknown): CheckedChangePassword {
  const fail = (code: string, message: string): CheckedChangePassword => ({ ok: false, status: 400, code, message });
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter((k) => !CHANGE_PASSWORD_KEYS.has(k));
  if (extra.length > 0) return fail("INVALID_INPUT", `These fields can't be sent: ${extra.slice(0, 5).join(", ")}.`);
  if ("revokeOtherSessions" in record && typeof record.revokeOtherSessions !== "boolean") return fail("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  const current = record.currentPassword;
  if (typeof current !== "string" || current.length < 1 || current.length > SIGN_UP_LIMITS.passwordMax) return fail("INVALID_PASSWORD", AUTH_MESSAGES.INVALID_PASSWORD);
  const next = record.newPassword;
  if (typeof next !== "string") return fail("INVALID_INPUT", AUTH_MESSAGES.PASSWORD_LENGTH);
  if (next.length < SIGN_UP_LIMITS.passwordMin) return fail("PASSWORD_TOO_SHORT", AUTH_MESSAGES.PASSWORD_LENGTH);
  if (next.length > SIGN_UP_LIMITS.passwordMax) return fail("PASSWORD_TOO_LONG", AUTH_MESSAGES.PASSWORD_LENGTH);
  return { ok: true, value: { currentPassword: current, newPassword: next } };
}

/** API.md §2: at most 64 KB, valid JSON. Returns the parsed value or the error answer. */
async function readJsonBody(request: Request): Promise<{ value: unknown } | Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return authError(413, "PAYLOAD_TOO_LARGE", AUTH_MESSAGES.INVALID_INPUT);
  // Read chunk by chunk and stop as soon as the limit is passed, so a body sent without (or with a
  // false) Content-Length is never read into memory in full.
  const text = await readTextUpTo(request, MAX_BODY_BYTES);
  if (text === null) return authError(413, "PAYLOAD_TOO_LARGE", AUTH_MESSAGES.INVALID_INPUT);
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return authError(400, "INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  }
}

/** The body as UTF-8 text, or null once it is over `maxBytes` (reading stops there). */
async function readTextUpTo(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/** A copy of the request with a new JSON body. */
function withJsonBody(request: Request, value: unknown): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, { method: "POST", headers, body: JSON.stringify(value) });
}

function tooManyAttempts(retryAfterSeconds: number): Response {
  return authError(429, "TOO_MANY_ATTEMPTS", AUTH_MESSAGES.TOO_MANY_ATTEMPTS, { "Retry-After": String(retryAfterSeconds) });
}

async function errorCodeOf(response: Response): Promise<unknown> {
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) return undefined;
  const body = (await response.clone().json().catch(() => null)) as { code?: unknown } | null;
  return body?.code;
}

function defaultLogError(message: string, error: unknown): void {
  console.error(message, error instanceof Error ? error.message : error);
}

export type SignUpBody = { name: string; email: string; password: string };
type Checked = { ok: true; value: SignUpBody } | { ok: false; status: 400; code: string; message: string };

const SIGN_UP_KEYS = new Set(["name", "email", "password"]);

/**
 * API.md A1 body: exactly name (1–80, trimmed), email (valid, ≤ 254, lowercased) and password
 * (8–128). Any other field (role, status, image, callbackURL, rememberMe, …) is refused.
 */
export function checkSignUpBody(body: unknown): Checked {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return invalid("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter((k) => !SIGN_UP_KEYS.has(k));
  if (extra.length > 0) return invalid("INVALID_INPUT", `These fields can't be sent: ${extra.slice(0, 5).join(", ")}.`);

  const name = typeof record.name === "string" ? record.name.normalize("NFC").trim() : "";
  if (name.length < 1 || name.length > SIGN_UP_LIMITS.nameMax) return invalid("INVALID_INPUT", AUTH_MESSAGES.INVALID_NAME);

  const email = normalizeEmail(typeof record.email === "string" ? record.email : "");
  if (!email.ok) return invalid("INVALID_EMAIL", AUTH_MESSAGES.INVALID_EMAIL);

  const password = record.password;
  if (typeof password !== "string") return invalid("INVALID_INPUT", AUTH_MESSAGES.PASSWORD_LENGTH);
  if (password.length < SIGN_UP_LIMITS.passwordMin) return invalid("PASSWORD_TOO_SHORT", AUTH_MESSAGES.PASSWORD_LENGTH);
  if (password.length > SIGN_UP_LIMITS.passwordMax) return invalid("PASSWORD_TOO_LONG", AUTH_MESSAGES.PASSWORD_LENGTH);

  return { ok: true, value: { name, email: email.email, password } };
}

export type SignInBody = { email: string; password: string };
type CheckedSignIn = { ok: true; value: SignInBody } | { ok: false; status: 400; code: string; message: string };

const SIGN_IN_KEYS = new Set(["email", "password", "rememberMe"]);

/**
 * API.md A2 body: email (valid, ≤ 254, lowercased) and password (1–128). `rememberMe` may be sent
 * as a boolean but is dropped (sessions are always 30 days). Any other field is refused.
 */
export function checkSignInBody(body: unknown): CheckedSignIn {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return invalidSignIn("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter((k) => !SIGN_IN_KEYS.has(k));
  if (extra.length > 0) return invalidSignIn("INVALID_INPUT", `These fields can't be sent: ${extra.slice(0, 5).join(", ")}.`);
  if ("rememberMe" in record && typeof record.rememberMe !== "boolean") return invalidSignIn("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);

  const email = normalizeEmail(typeof record.email === "string" ? record.email : "");
  if (!email.ok) return invalidSignIn("INVALID_EMAIL", AUTH_MESSAGES.INVALID_EMAIL);

  const password = record.password;
  if (typeof password !== "string" || password.length < 1 || password.length > SIGN_IN_LIMITS.passwordMax) {
    return invalidSignIn("INVALID_INPUT", AUTH_MESSAGES.INVALID_INPUT);
  }
  return { ok: true, value: { email: email.email, password } };
}

function invalidSignIn(code: string, message: string): CheckedSignIn {
  return { ok: false, status: 400, code, message };
}

function invalid(code: string, message: string): Checked {
  return { ok: false, status: 400, code, message };
}

/**
 * API.md §3.6: the Origin header must be the app's own origin. Without an Origin header, the
 * browser's `Sec-Fetch-Site: same-origin` is accepted instead. Anything else is refused.
 */
export function isSameOrigin(headers: Headers, appOrigins: readonly string[]): boolean {
  const origin = headers.get("origin");
  if (origin !== null) return appOrigins.includes(origin);
  return headers.get("sec-fetch-site") === "same-origin";
}

function isJson(headers: Headers): boolean {
  const type = headers.get("content-type") ?? "";
  return type.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/**
 * The caller's IP address for the rate limit.
 * - On Vercel, X-Forwarded-For is written by Vercel itself (a caller can't fake it): use it.
 * - Anywhere else (your computer, `next start`), the header is whatever the caller sent, so it is
 *   ignored and all requests share one counter. Faking an address must never buy more attempts.
 */
export const SHARED_IP_BUCKET = "untrusted-network";

export function clientIp(headers: Headers, trustForwardedFor: boolean): string {
  if (!trustForwardedFor) return SHARED_IP_BUCKET;
  const first = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || SHARED_IP_BUCKET;
}

/** Better Auth's duplicate-email error, renamed to the API.md code and wording. */
async function renameSignUpErrors(response: Response): Promise<Response> {
  if (response.ok) return response;
  const code = await errorCodeOf(response);
  if (code !== "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" && code !== "USER_ALREADY_EXISTS") return response;
  return authError(422, "USER_ALREADY_EXISTS", AUTH_MESSAGES.USER_ALREADY_EXISTS);
}

export function authError(status: number, code: string, message: string, extraHeaders: Record<string, string> = {}): Response {
  return Response.json({ code, message }, { status, headers: { "Cache-Control": "no-store", ...extraHeaders } });
}
