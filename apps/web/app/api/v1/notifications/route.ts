import { API_RATE_LIMITS, InvalidNotificationCursorError, listNotifications } from "@bytereel/db";
import { apiRoute } from "@/lib/api/server";
import { ApiProblem } from "@/lib/api/v1";
import { notificationsQuery } from "@/lib/notifications/api";

// B5 GET /api/v1/notifications (docs/API.md B5, F32): the bell's list. Only the signed-in user's own
// notifications, newest first (`createdAt` desc, `_id` desc). Query: `unreadOnly` (true | false),
// `limit` 1–50 (20), `cursor` (from `nextCursor`, made for the same `unreadOnly`). Answer:
// { items: Notification[], nextCursor, unreadCount } (`unreadCount` and each item's `icon` / `link` are
// additive). Rate: the shared 300 reads per minute. Notifications are kept 30 days (TTL index).

export const GET = apiRoute({
  rateLimit: API_RATE_LIMITS.readsPerUser,
  handle: async ({ db, user, request }) => {
    const query = notificationsQuery(new URL(request.url));
    try {
      return await listNotifications(db, user.id, query);
    } catch (error) {
      if (error instanceof InvalidNotificationCursorError) throw new ApiProblem(400, "INVALID_INPUT", error.message, { issues: [{ path: "cursor", message: "invalid cursor" }] });
      throw error;
    }
  },
});
