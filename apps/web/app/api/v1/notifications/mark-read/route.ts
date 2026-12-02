import { API_RATE_LIMITS, markNotificationsRead } from "@bytereel/db";
import { apiRoute } from "@/lib/api/server";
import { MarkReadBodySchema, type MarkReadBody } from "@/lib/notifications/api";

// B6 POST /api/v1/notifications/mark-read (docs/API.md B6, F32). Origin + session checks, 30 per minute
// (its own counter). Body: exactly one of `ids` (1–100 notification ids) or `all: true` (strict JSON).
// Only the user's own unread notifications change (`readAt` = now); unknown, foreign or already-read ids
// are ignored and not counted. Answer 200 → { updated }.

export const POST = apiRoute<MarkReadBody>({
  rateLimit: API_RATE_LIMITS.markNotificationsReadPerUser,
  body: MarkReadBodySchema,
  handle: async ({ db, user, body }) => ({ updated: await markNotificationsRead(db, user.id, body.all ? { all: true } : { ids: body.ids ?? [] }) }),
});
