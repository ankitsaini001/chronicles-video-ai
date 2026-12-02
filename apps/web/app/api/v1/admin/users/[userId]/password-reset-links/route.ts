import { API_RATE_LIMITS, createAdminResetLink } from "@bytereel/db";
import { CreateResetLinkBodySchema, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";
import { ApiResult } from "@/lib/api/v1";
import { readAuthConfig } from "@/lib/auth/config";
import { resetPageUrl } from "@/lib/auth/password-reset";

// I7 POST /api/v1/admin/users/{userId}/password-reset-links (docs/API.md §3.5, §14.9; F35). ADMINS ONLY
// (`access: "admin"`: a manager or a creator → 403 FORBIDDEN `admin_only`), the shared admin counter (120 per
// minute). Body {}. Only for an `active` or `suspended` account (a suspended person can set a password but
// still can't log in until reactivated); a `deleting` one → 409 INVALID_STATE `deleting`; your own account →
// 409 `self` ("Use Settings → Change password."); 404 for a missing user or a bad id. ONE transaction: the
// user's older reset links deleted (also one from the email), the new one saved, audit
// `user.password_reset_link_created` (no token). Answer 201 { url, expiresAt }: the ONLY time the link is
// shown (never stored in plain anywhere else, never logged). The address is the app's own (BETTER_AUTH_URL).

export async function POST(request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> {
  const { userId } = await params;
  return apiRoute({
    access: "admin",
    rateLimit: API_RATE_LIMITS.adminPerUser,
    body: CreateResetLinkBodySchema,
    handle: async ({ db, user }) => {
      const settings = readAuthConfig(process.env);
      if (!settings.ok) throw new Error("Login settings are missing (BETTER_AUTH_URL).");
      let link;
      try {
        link = await createAdminResetLink(db, { adminId: user.id, userId });
      } catch (error) {
        return toAdminProblem(error);
      }
      return new ApiResult(201, { url: resetPageUrl(settings.config.appOrigin, link.token), expiresAt: link.expiresAt.toISOString() });
    },
  })(request);
}
