import { API_RATE_LIMITS, listAdminUsers } from "@bytereel/db";
import { toAdminProblem, usersQuery } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";

// I4 GET /api/v1/admin/users (docs/API.md §14.9; F34). Staff only (managers and admins), 120 per minute. Newest first;
// `q` = name or email prefix, `status` (active | suspended | deleting), `limit` 1–100 (50), `cursor`.
// Each row: projects, videos this month, cost this month (paid now and on paid plans, India time) and
// the Instagram username. Metadata only.

export const GET = apiRoute({
  access: "staff",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: async ({ db, request }) => {
    try {
      return await listAdminUsers(db, usersQuery(new URL(request.url)));
    } catch (error) {
      return toAdminProblem(error);
    }
  },
});
