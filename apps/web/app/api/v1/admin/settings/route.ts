import { API_RATE_LIMITS, SettingsStaleError, updateEmailSettings } from "@bytereel/db";
import { UpdateSettingsBodySchema } from "@/lib/admin/api";
import { loadAdminSettings } from "@/lib/admin/settings";
import { apiRoute } from "@/lib/api/server";
import { ApiProblem } from "@/lib/api/v1";

// I11 GET and I12 PUT /api/v1/admin/settings (docs/API.md §14.9; built in F35 with ONLY the `emails` section,
// F36 adds maintenance, limits, ceilings, models and voices). ADMINS ONLY (`access: "admin"`: a manager or a
// creator → 403 FORBIDDEN `admin_only`), the shared admin counter (120 per minute).
// I11: { version, emails { resetPerAddressPer24h, resetPerDayApp }, updatedAt, updatedBy, resetEmailsToday { sent, resetsAt } }.
// I12: { expectedVersion, emails { resetPerAddressPer24h 1–10, resetPerDayApp 0–100 } } → ONE transaction: the
// conditional write on `version` + audit `settings.updated` { from, to } (only the changed fields). Another
// admin saved first → 409 STALE_VERSION "Settings were changed by someone else. Reload and try again."
// (details expectedVersion, currentVersion). Out of range → 400 INVALID_INPUT with the field. Answer 200 → the
// same shape as I11. No cache: A7 reads the document directly, so a save applies to the next request.

export const GET = apiRoute({
  access: "admin",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: async ({ db }) => loadAdminSettings(db),
});

export const PUT = apiRoute({
  access: "admin",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  body: UpdateSettingsBodySchema,
  handle: async ({ db, user, body }) => {
    try {
      await updateEmailSettings(db, { adminId: user.id, expectedVersion: body.expectedVersion, emails: body.emails });
    } catch (error) {
      if (error instanceof SettingsStaleError) {
        throw new ApiProblem(409, "STALE_VERSION", error.message, { expectedVersion: error.expectedVersion, currentVersion: error.currentVersion });
      }
      throw error;
    }
    return loadAdminSettings(db);
  },
});
