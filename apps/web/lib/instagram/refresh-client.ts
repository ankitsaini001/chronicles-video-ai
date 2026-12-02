import { INSTAGRAM_GRAPH_URL } from "./meta-client";

// F32: renewing the long-lived Instagram token (server only; ARCHITECTURE §17.6). Instagram API with
// Instagram Login, as Meta documents it ("Refresh a long-lived token"):
//   GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=<token>
//   → { access_token, token_type, expires_in } (a new ~60-day token). The token must be at least 24 hours
//   old and still valid. No app secret is needed.
// The token goes in the address as Meta documents (like F28's calls); nothing logs fetch addresses. An
// error carries only the HTTP status, Meta's numeric code and its error type name (never a token or
// Meta's own text).

export const REFRESH_TIMEOUT_MS = 15_000;
/** A renewed token must last at least a day and at most ~1 year, or the answer is not trusted. */
const MIN_EXPIRES_IN = 24 * 60 * 60;
const MAX_EXPIRES_IN = 366 * 24 * 60 * 60;

/**
 * - `invalid`: Instagram says the token is invalid or expired: code 190 (any subcode) or 102 (session):
 *   the creator must reconnect. Other OAuthException codes (100 bad parameter, 10 / 200–299 permissions,
 *   368 temporary block, …) are NOT a dead token (code review SHOULD 1): `rejected`.
 * - `transient`: no answer in time, network, 5xx, 429, a rate-limit code, or an unreadable answer: try
 *   again tomorrow.
 * - `rejected`: any other refusal: nothing changes (logged), tried again tomorrow.
 */
export type RefreshErrorKind = "invalid" | "transient" | "rejected";

export class InstagramRefreshError extends Error {
  override name = "InstagramRefreshError";
  constructor(
    readonly kind: RefreshErrorKind,
    readonly status: number | null = null,
    readonly code: number | null = null,
    readonly type: string | null = null,
  ) {
    super(`Instagram token refresh failed: ${kind}${status !== null ? ` (HTTP ${status})` : ""}${code !== null ? ` code ${code}` : ""}${type ? ` ${type}` : ""}.`);
  }
}

export type RefreshedToken = { accessToken: string; expiresInSeconds: number };

/** What the renewal needs from Instagram (the real client below, or the e2e stand-in). */
export interface InstagramTokenRefresher {
  refresh(accessToken: string): Promise<RefreshedToken>;
}

/** Rate-limit and temporary codes (Meta's error codes page): never a reason to ask for a reconnect. */
const TEMPORARY_CODES = new Set([1, 2, 4, 17, 32, 341, 613, -1, -2]);

/** What a refused answer means. Meta's error `type` name is kept on the error for the log only. */
export function refusalKind(status: number, code: number | null): RefreshErrorKind {
  if (status >= 500 || status === 429) return "transient";
  if (code !== null && TEMPORARY_CODES.has(code)) return "transient";
  if (code === 190 || code === 102) return "invalid";
  // Any other refusal, OAuthException or not: nothing changes (a token past its end is caught by its date).
  return "rejected";
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class MetaTokenRefresher implements InstagramTokenRefresher {
  constructor(
    private readonly fetchImpl: Fetch = (input, init) => fetch(input, init),
    private readonly timeoutMs: number = REFRESH_TIMEOUT_MS,
  ) {}

  async refresh(accessToken: string): Promise<RefreshedToken> {
    const url = new URL(`${INSTAGRAM_GRAPH_URL}/refresh_access_token`);
    url.searchParams.set("grant_type", "ig_refresh_token");
    url.searchParams.set("access_token", accessToken);
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), { method: "GET", signal: AbortSignal.timeout(this.timeoutMs), cache: "no-store" });
    } catch {
      throw new InstagramRefreshError("transient");
    }
    let json: unknown = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    if (!response.ok) {
      const error = (json as { error?: { code?: unknown; type?: unknown } } | null)?.error;
      const code = typeof error?.code === "number" ? error.code : null;
      const type = typeof error?.type === "string" && /^\w{1,40}$/.test(error.type) ? error.type : null;
      throw new InstagramRefreshError(refusalKind(response.status, code), response.status, code, type);
    }
    const record = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
    const token = typeof record?.access_token === "string" ? record.access_token.trim() : "";
    const expiresIn = typeof record?.expires_in === "number" ? record.expires_in : Number(record?.expires_in);
    if (!token || !Number.isFinite(expiresIn) || expiresIn < MIN_EXPIRES_IN || expiresIn > MAX_EXPIRES_IN) throw new InstagramRefreshError("transient", response.status);
    return { accessToken: token, expiresInSeconds: Math.floor(expiresIn) };
  }
}
