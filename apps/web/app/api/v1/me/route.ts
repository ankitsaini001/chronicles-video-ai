import { API_RATE_LIMITS, updateUserDefaults, UpdateMeBodySchema } from "@bytereel/db";
import { deleteAccount } from "@/lib/account/delete-account";
import { DeleteAccountBodySchema, deleteAccountFingerprint } from "@/lib/account/delete-account-body";
import { getMe } from "@/lib/account/me";
import { apiRoute } from "@/lib/api/server";
import { toApiProblem } from "@/lib/plan/api";

// B1 GET /api/v1/me (docs/API.md §14.2): the signed-in user's profile, defaults, usage and alerts.
// Signed out (or not `active`) → 401 UNAUTHENTICATED; 300 requests per minute per user.

export const GET = apiRoute({
  rateLimit: API_RATE_LIMITS.readsPerUser,
  handle: ({ user }) => getMe(user),
});

// B2 PATCH /api/v1/me (F33): name (1–80), defaultLanguage (only an enabled language; a switched-off
// one → 422 LANGUAGE_UNAVAILABLE), defaultVoiceGender. At least one field; anything else (timezone
// too: the app shows India time only, founder 2026-11-29) → 400. 30 per minute. Answer: the new `Me`.
export const PATCH = apiRoute({
  rateLimit: API_RATE_LIMITS.updateMePerUser,
  body: UpdateMeBodySchema,
  handle: async ({ db, user, body }) => {
    try {
      const saved = await updateUserDefaults(db, user.id, body);
      return getMe({ ...user, name: saved.name, defaultLanguage: saved.defaultLanguage ?? user.defaultLanguage, defaultVoiceGender: saved.defaultVoiceGender ?? user.defaultVoiceGender });
    } catch (error) {
      return toApiProblem(error);
    }
  },
});

// B3 DELETE /api/v1/me (F33): delete the account (30-day soft delete). Body { password, confirm: "DELETE" },
// Idempotency-Key required, 3 per hour. 202 + session cookie cleared · 403 wrong_password ·
// 409 INVALID_STATE while a post is being published. See lib/account/delete-account.ts.
export const DELETE = apiRoute({
  rateLimit: API_RATE_LIMITS.deleteAccountPerUser,
  body: DeleteAccountBodySchema,
  idempotent: true,
  fingerprintBody: deleteAccountFingerprint,
  handle: ({ db, user, body, idempotencyLock }) => deleteAccount(db, { userId: user.id, body, idempotencyLock }),
});
