import { API_RATE_LIMITS, appTodayUsage } from "@bytereel/db";
import { apiRoute } from "@/lib/api/server";

// I10 GET /api/v1/admin/usage (docs/API.md §14.9, F36, lean): the Today box on Admin → API costs. The app's
// usage against each app limit (Admin → Settings): ElevenLabs characters this month (UTC month), Gemini
// requests and ₹ this India day (from the call log), plus the videos made this India day (no limit).
// Staff (managers and admins: they already see API costs), the shared admin counter. Read only.
// Answer: { ceilings: [{ name, used, limit, percent, period, resetsAt }], videosToday, resetsAt }.
// The statistics of the planned I10 (render success rate, median times) wait for real users.

export const GET = apiRoute({
  access: "staff",
  rateLimit: API_RATE_LIMITS.adminPerUser,
  handle: ({ db }) => appTodayUsage(db),
});
