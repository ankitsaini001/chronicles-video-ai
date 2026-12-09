import { API_RATE_LIMITS, listAdminJobs } from "@bytereel/db";
import { jobsQuery, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";
import { refreshJob } from "@/lib/plan/jobs";

// I8 GET /api/v1/admin/jobs (docs/API.md §14.9, F36): failed and stuck jobs of every creator, newest first.
// ADMINS ONLY (`access: "admin"`: a manager or a creator → 403 FORBIDDEN `admin_only`; founder decision 3),
// the shared admin counter (120 per minute). Query: `filter` failed (default) | stuck | recent, `type`
// (plan | revise | generate | caption | publish), `limit` 1–100 (50), `cursor`.
// Opening the list (the first page only: no `cursor`) runs the same stuck-job rule as the project pages on
// the active jobs that have not moved for 10 minutes, not a scheduled post's sleeping publish job (refreshJob:
// checkStuckJob + re-send a lost start event), so a stuck job is failed (retryable) before the list is read. Answer: { items: AdminJob[], nextCursor }.

export const GET = apiRoute({
  access: "admin",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: async ({ db, request }) => {
    const query = jobsQuery(new URL(request.url));
    try {
      return await listAdminJobs(db, query, (job) => refreshJob(db, job));
    } catch (error) {
      return toAdminProblem(error);
    }
  },
});
