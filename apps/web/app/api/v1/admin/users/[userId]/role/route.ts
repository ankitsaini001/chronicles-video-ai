import { API_RATE_LIMITS, setUserRole } from "@bytereel/db";
import { SetRoleBodySchema, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";

// I16 PUT /api/v1/admin/users/{userId}/role (docs/API.md §14.9; F34, founder 2026-12-02). ADMINS ONLY
// (`access: "admin"`: a manager or a creator → 403 FORBIDDEN `admin_only`), the shared admin counter (120 per
// minute). Body { role: "creator" | "manager" | "admin" }. ONE transaction: a conditional write on the user
// (the role as read, + status active when promoting) and the audit entry `user.role_changed` { from, to }
// (actor = the admin, no email). The same role → 200 unchanged, no audit entry. Refused: your own role (409
// INVALID_STATE self), making a non-active account a manager or admin (409 not_active), changed meanwhile
// (409 changed); 404 for a missing user or a bad id. Takes effect on the user's next request (the role is
// read fresh on every request); no logout. Answer 200 → AdminUser.

export async function PUT(request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> {
  const { userId } = await params;
  return apiRoute({
    access: "admin",
    rateLimit: API_RATE_LIMITS.adminPerUser,
    body: SetRoleBodySchema,
    handle: async ({ db, user, body }) => {
      try {
        return (await setUserRole(db, { adminId: user.id, userId, role: body.role })).user;
      } catch (error) {
        return toAdminProblem(error);
      }
    },
  })(request);
}
