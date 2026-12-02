import { addAllowlistEntry, API_RATE_LIMITS, listAllowlist } from "@bytereel/db";
import { AddInviteBodySchema, allowlistQuery, toAdminProblem } from "@/lib/admin/api";
import { apiRoute } from "@/lib/api/server";
import { ApiResult } from "@/lib/api/v1";

// I1 GET /api/v1/admin/allowlist and I2 POST (docs/API.md §14.9; F34). Staff only (managers and admins; 403 `admin_only` for creators),
// 120 per minute per admin. I1: newest first, `q` = email prefix, `limit` 1–100 (50), `cursor`.
// I2: body { email, note? } → 201 AllowlistEntry; the same email twice → 409 ALREADY_EXISTS. One
// transaction with the audit entry `allowlist.added`.

export const GET = apiRoute({
  access: "staff",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: async ({ db, request }) => {
    try {
      return await listAllowlist(db, allowlistQuery(new URL(request.url)));
    } catch (error) {
      return toAdminProblem(error);
    }
  },
});

export const POST = apiRoute({
  access: "staff",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  body: AddInviteBodySchema,
  handle: async ({ db, user, body }) => {
    try {
      return new ApiResult(201, await addAllowlistEntry(db, { adminId: user.id, email: body.email, note: body.note ?? null }));
    } catch (error) {
      return toAdminProblem(error);
    }
  },
});
