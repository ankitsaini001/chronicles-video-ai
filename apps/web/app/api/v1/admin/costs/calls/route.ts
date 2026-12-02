import { API_RATE_LIMITS, costCallLog } from "@bytereel/db";
import { callLogQuery, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";

// I15 GET /api/v1/admin/costs/calls?provider=&period=&limit=&cursor= (docs/API.md §14.9; F34). Staff only (managers and admins),
// 120 per minute. Read only. One service's calls, newest first, in cursor pages: time, user email (or
// "Deleted user"), operation, model, units, result, ₹ paid now and on paid plans (null = price unknown).
// Never what a creator typed (providerUsage stores none).

export const GET = apiRoute({
  access: "staff",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: async ({ db, request }) => {
    try {
      return await costCallLog(db, callLogQuery(new URL(request.url)));
    } catch (error) {
      return toAdminProblem(error);
    }
  },
});
