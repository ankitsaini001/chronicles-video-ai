import { API_RATE_LIMITS, costPerUser } from "@bytereel/db";
import { periodQuery, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";

// I14 GET /api/v1/admin/costs/users?period= (docs/API.md §14.9; F34). Staff only (managers and admins), 120 per minute. Read
// only. Per user: videos made, Gemini ₹, voice ₹, total, ₹ per video (paid now and on paid plans), the
// biggest first. Erased accounts' usage is one "Deleted user" row.

export const GET = apiRoute({
  access: "staff",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: async ({ db, request }) => {
    try {
      return await costPerUser(db, periodQuery(new URL(request.url)));
    } catch (error) {
      return toAdminProblem(error);
    }
  },
});
