import { decryptToken, encryptToken, isRenewalDue, tokenAad, type ExpiryReason, type InstagramConnectionDocument, type TokenKeysResult } from "@bytereel/db";
import { InstagramRefreshError, type InstagramTokenRefresher } from "./refresh-client";

// F32: the ONE renewal function (ARCHITECTURE §17.6), used by the daily job (`refresh-instagram-tokens`)
// and by the publish job before it posts. Kept free of Inngest and of the real database (the store,
// Instagram and the keys are passed in), so the tests run it with fakes.
//
// For one connection:
//   - not `active` / no token → nothing ("skipped");
//   - its end has passed → `expired` + one reconnect notification, no call to Instagram;
//   - fewer than 10 days left and older than 24 hours (isRenewalDue) → ask Instagram for a new token:
//       new token → encrypted (AES-256-GCM, bound to `${ownerId}:${igUserId}`), saved with its new end
//       and `lastRefreshedAt`, conditional on the token we started from (a racing caller that saved first
//       wins; we change nothing: "lost_race");
//       Instagram says invalid / expired (code 190, OAuthException) → `expired` + one notification;
//       anything temporary (5xx, 429, timeout, network) or unexpected → nothing changes, try tomorrow;
//   - else "not_due".
// A token that can't be decrypted, or token keys that aren't set up, change NOTHING (that's our setup,
// not the creator's connection; the server log says so). Tokens never reach a log or an error.

export type RenewOutcome = "renewed" | "not_due" | "expired" | "transient" | "lost_race" | "skipped" | "not_set_up";

export interface RenewalStore {
  save(input: { connection: InstagramConnectionDocument; accessToken: ReturnType<typeof encryptToken>; tokenExpiresAt: Date; now: Date }): Promise<boolean>;
  expire(input: { connection: InstagramConnectionDocument; reason: ExpiryReason; now: Date }): Promise<boolean>;
}

export type RefresherSetup = { ok: true; refresher: InstagramTokenRefresher } | { ok: false; problems: string[] };

export interface RenewalDeps {
  store: RenewalStore;
  refresher: () => RefresherSetup;
  keys: () => TokenKeysResult;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export async function renewConnection(connection: InstagramConnectionDocument, deps: RenewalDeps): Promise<RenewOutcome> {
  const now = deps.now?.() ?? new Date();
  const log = deps.log ?? ((level, message) => console[level](message));
  const label = `Instagram connection ${connection._id.toHexString()}`;
  if (connection.status !== "active" || !connection.accessToken) return "skipped";

  if (connection.tokenExpiresAt.getTime() <= now.getTime()) {
    const marked = await deps.store.expire({ connection, reason: "token_past_end", now });
    log("warn", `${label}: the token's end has passed; ${marked ? "marked expired (reconnect needed)" : "already changed"}.`);
    return marked ? "expired" : "lost_race";
  }
  if (!isRenewalDue(connection, now)) return "not_due";

  const keys = deps.keys();
  const setup = deps.refresher();
  if (!keys.ok || !setup.ok) {
    log("error", `${label}: token renewal is not set up: ${[...(keys.ok ? [] : keys.problems), ...(setup.ok ? [] : setup.problems)].join(" ")}`.slice(0, 400));
    return "not_set_up";
  }
  const aad = tokenAad(connection.ownerId, connection.igUserId);
  let plain: string;
  try {
    plain = decryptToken(connection.accessToken, keys.keys, aad);
  } catch {
    log("error", `${label}: the stored token could not be decrypted (check TOKEN_ENCRYPTION_KEYS); nothing changed.`);
    return "not_set_up";
  }

  let renewed: { accessToken: string; expiresInSeconds: number };
  try {
    renewed = await setup.refresher.refresh(plain);
  } catch (error) {
    if (error instanceof InstagramRefreshError && error.kind === "invalid") {
      const marked = await deps.store.expire({ connection, reason: "token_invalid", now });
      log("warn", `${label}: Instagram refused the token (${error.message}); ${marked ? "marked expired (reconnect needed)" : "already changed"}.`);
      return marked ? "expired" : "lost_race";
    }
    const what = error instanceof InstagramRefreshError ? error.message : error instanceof Error ? error.name : "unknown error";
    log("warn", `${label}: renewal didn't work this time (${what}); nothing changed, tried again tomorrow.`);
    return "transient";
  }

  const saved = await deps.store.save({
    connection,
    accessToken: encryptToken(renewed.accessToken, keys.keys, aad),
    tokenExpiresAt: new Date(now.getTime() + renewed.expiresInSeconds * 1000),
    now,
  });
  log("info", `${label}: ${saved ? "token renewed" : "renewed by another caller first; nothing changed"}.`);
  return saved ? "renewed" : "lost_race";
}
