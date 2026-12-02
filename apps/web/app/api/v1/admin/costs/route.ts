import { API_RATE_LIMITS, costSummary } from "@bytereel/db";
import { periodQuery, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";

// I13 GET /api/v1/admin/costs?period= (docs/API.md §14.9; F34). Staff only (managers and admins), 120 per minute. Read only.
// One card per service (Gemini split by operation, ElevenLabs, Meta, video rendering) with calls, failed
// calls, units, "paid now" (stored estCostInr) and "on paid plans" (priced from the stored units with
// packages/db/src/price-list.ts), totals, videos made and the cost per video. period: today | month
// (default) | 30d | YYYY-MM, India time.

export const GET = apiRoute({
  access: "staff",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: async ({ db, request }) => {
    try {
      return await costSummary(db, periodQuery(new URL(request.url)));
    } catch (error) {
      return toAdminProblem(error);
    }
  },
});
