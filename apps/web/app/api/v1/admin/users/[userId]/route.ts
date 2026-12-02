import { API_RATE_LIMITS, getAdminUser, setUserStatus } from "@bytereel/db";
import { SetStatusBodySchema, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";
import { sendJobCancelled } from "@/lib/plan/jobs";

// I5 GET and I6 PATCH /api/v1/admin/users/{userId} (docs/API.md §14.9; F34). Staff only (managers and admins), 120 per minute.
// I5: the list row + today's usage, failed logins / lock, the last 10 jobs, the deletion ("N days left")
// or the suspension reason. 404 for a missing user or a bad id.
// I6: { status: "suspended", reason } suspends (ONE transaction: sessions deleted, jobs asked to stop,
// scheduled / publish_failed posts → approval_invalidated with their waiting jobs cancelled, audit
// `user.suspended`); refused while a post is being published (409 post_publishing), for your own account
// (409 self), for an admin or manager account (409 staff: "Change their role to Creator first."; every I6
// change, founder 2026-12-02) and for a deleting account (409 deleting). { status: "active" } reactivates a suspended account
// (lock cleared, audit `user.reactivated`) or restores a deleting one before its eraseAfter (the F33 restore,
// lock cleared, audit `account.restored` via admin; after it → 409 erase_due; changed meanwhile → 409
// changed). AFTER the commit: `job.cancelled` for each
// cancelled waiting job. Answer 200 → AdminUser.

export async function GET(request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> {
  const { userId } = await params;
  return apiRoute({
    access: "staff",
    rateLimit: API_RATE_LIMITS.adminPerUser,
    handle: async ({ db }) => {
      try {
        return await getAdminUser(db, userId);
      } catch (error) {
        return toAdminProblem(error);
      }
    },
  })(request);
}

export async function PATCH(request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> {
  const { userId } = await params;
  return apiRoute({
    access: "staff",
    rateLimit: API_RATE_LIMITS.adminPerUser,
    body: SetStatusBodySchema,
    handle: async ({ db, user, body }) => {
      let out;
      try {
        out = await setUserStatus(db, { adminId: user.id, userId, status: body.status, reason: body.reason ?? null });
      } catch (error) {
        return toAdminProblem(error);
      }
      for (const jobId of out.cancelledJobIds) await sendJobCancelled(jobId.toHexString());
      return out.user;
    },
  })(request);
}
