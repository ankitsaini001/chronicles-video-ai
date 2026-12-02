import { API_RATE_LIMITS, removeAllowlistEntry } from "@bytereel/db";
import { toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";

// I3 DELETE /api/v1/admin/allowlist/{entryId} (docs/API.md §14.9; F34). Staff only (managers and admins). Removes the invite
// (stops FUTURE sign-ups; an existing account is not touched: suspend it with I6). One transaction with the
// audit entry `allowlist.removed`. 200 { deleted: true } · 404 for a missing entry or a bad id.

export async function DELETE(request: Request, { params }: { params: Promise<{ entryId: string }> }): Promise<Response> {
  const { entryId } = await params;
  return apiRoute({
    access: "staff",
    rateLimit: API_RATE_LIMITS.adminPerUser,
    handle: async ({ db, user }) => {
      try {
        return await removeAllowlistEntry(db, { adminId: user.id, entryId });
      } catch (error) {
        return toAdminProblem(error);
      }
    },
  })(request);
}
