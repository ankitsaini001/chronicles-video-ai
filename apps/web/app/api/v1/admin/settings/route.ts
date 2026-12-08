import { API_RATE_LIMITS, SettingsStaleError, updateSettings } from "@bytereel/db";
import { UpdateSettingsBodySchema } from "@/lib/admin/api";
import { loadAdminSettings } from "@/lib/admin/settings";
import { apiRoute } from "@/lib/api/server";
import { ApiProblem } from "@/lib/api/v1";

// I11 GET and I12 PUT /api/v1/admin/settings (docs/API.md §14.9; built in F35 with the `emails` section,
// F36 adds `maintenance`, `limits` and `ceilings`; models and voices stay in .env). ADMINS ONLY (`access:
// "admin"`: a manager or a creator → 403 FORBIDDEN `admin_only`), the shared admin counter (120 per minute).
// I11: { version, emails, maintenance, limits, ceilings, updatedAt, updatedBy, resetEmailsToday { sent, resetsAt },
// appToday (read only: the app's usage against each app limit, as I10) }.
// I12: { expectedVersion, emails?, maintenance?, limits?, ceilings? } (each given section complete; at least
// one) → ONE transaction: the conditional write on `version` + audit `settings.updated` { from, to } (only the
// changed fields). Another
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
      const { expectedVersion, ...changes } = body;
      await updateSettings(db, { adminId: user.id, expectedVersion, changes });
    } catch (error) {
      if (error instanceof SettingsStaleError) {
        throw new ApiProblem(409, "STALE_VERSION", error.message, { expectedVersion: error.expectedVersion, currentVersion: error.currentVersion });
      }
      throw error;
    }
    return loadAdminSettings(db);
  },
});
