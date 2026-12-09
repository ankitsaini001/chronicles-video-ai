import type { ClientSession, Db } from "mongodb";
import { DAY_MS, istDayStart } from "./admin-common";
import { PROVIDER_USAGE_COLLECTION } from "./provider-usage";
import { RENDERS_COLLECTION } from "./renders";
import { readSettings, type AppSettings } from "./settings";
import { USAGE_LIMITS } from "./usage";
import { APP_USAGE_OWNER_ID, APP_USAGE_TIMEZONE, readUsageCount, usageCounterPeriod } from "./usage-counters";

// F36: the limits as the admin set them (Admin → Settings), and the pause of new AI / video work.
// - `readAppLimits`: the numbers every check uses (one read of the settings document by `_id`, no cache, so
//   a save applies to the next request). Brainstorms per day stay fixed (not a setting).
// - `aiWorkPause`: is new AI / video work paused right now? Maintenance mode first, then the two daily
//   limits for the whole app, counted for the India day from the call log (`providerUsage`, no new counter):
//   Gemini requests (every Gemini row: reserved, final or failed) and rupees (the sum of `estCostInr`, ₹0 on
//   the free plans). It is a READ before the work starts (no reservation), so requests already on their way
//   can go a little over the limit (accepted, F36: a few requests at most; the jobs that run finish).
//   The two counts use the existing `provider_at` and `at` indexes.
// - `appTodayUsage` (I10, the Today box on Admin → API costs): the app's usage against each app limit.

/** The numbers every limit check uses (same names as USAGE_LIMITS, which stay the defaults). */
export type AppLimits = {
  videosPerDay: number;
  projectsPerDay: number;
  voiceCharactersPerMonth: number;
  planRequestsPerProject: number;
  brainstormsPerDay: number;
  /** The app-wide voice guard (all creators together, UTC calendar month). */
  appVoiceCharactersPerMonth: number;
};

export function limitsOf(settings: Pick<AppSettings, "limits" | "ceilings">): AppLimits {
  return {
    videosPerDay: settings.limits.videosPerUserPerDay,
    projectsPerDay: settings.limits.projectsPerUserPerDay,
    voiceCharactersPerMonth: settings.limits.voiceCharactersPerUserPerMonth,
    planRequestsPerProject: settings.limits.planRequestsPerProject,
    brainstormsPerDay: USAGE_LIMITS.brainstormsPerDay,
    appVoiceCharactersPerMonth: settings.ceilings.elevenLabsCharactersPerMonth,
  };
}

/** The limits now (throws if the settings can't be read: the request fails like any database error). */
export async function readAppLimits(db: Db, session?: ClientSession): Promise<AppLimits> {
  return limitsOf(await readSettings(db, session));
}

export const AI_PAUSE_MESSAGES = {
  /** 503 SPEND_CEILING for a daily app limit (Gemini requests or ₹). The screens add where the work is saved. */
  PAUSED_TODAY: "Video generation is paused for today",
  /** 503 MAINTENANCE. */
  MAINTENANCE: "Maintenance in progress. New AI and video work is paused for now. Please try again later.",
} as const;

export type DailyCeiling = "gemini_requests_day" | "spend_inr_day";

export type AiPause =
  | { code: "MAINTENANCE"; message: string; adminMessage: string | null }
  | { code: "SPEND_CEILING"; message: string; ceiling: DailyCeiling; resetsAt: Date };

/** The India day `now` is in: its start and its end (the next midnight IST, when the daily limits reset). */
export function indiaDay(now: Date): { from: Date; to: Date } {
  const from = istDayStart(now);
  return { from, to: new Date(from.getTime() + DAY_MS) };
}

const roundInr = (n: number) => Math.round(n * 100) / 100;

/** Gemini requests made this India day (every Gemini call-log row counts, also failed ones). */
export async function geminiRequestsToday(db: Db, now: Date = new Date()): Promise<number> {
  const { from, to } = indiaDay(now);
  return db.collection(PROVIDER_USAGE_COLLECTION).countDocuments({ provider: "gemini", at: { $gte: from, $lt: to } });
}

/** Rupees spent this India day on every service (the stored `estCostInr`: what we really pay; ₹0 on free plans). */
export async function spendInrToday(db: Db, now: Date = new Date()): Promise<number> {
  const { from, to } = indiaDay(now);
  const [row] = await db
    .collection(PROVIDER_USAGE_COLLECTION)
    .aggregate<{ total: number }>([{ $match: { at: { $gte: from, $lt: to } } }, { $group: { _id: null, total: { $sum: "$estCostInr" } } }])
    .toArray();
  return roundInr(row?.total ?? 0);
}

/**
 * Null when new AI / video work may start; else why not. Checked by C2, D5, D8, E2 (storyboard, change and
 * video jobs), C7, H1 and I9 BEFORE any job, count or provider call. Not by viewing, downloading,
 * publishing (H2, H6) or caption fixes (F4; they call no AI service). A limit of 0 pauses the work.
 */
export async function aiWorkPause(db: Db, now: Date = new Date(), current?: AppSettings): Promise<AiPause | null> {
  const settings = current ?? (await readSettings(db));
  if (settings.maintenance.active) return { code: "MAINTENANCE", message: AI_PAUSE_MESSAGES.MAINTENANCE, adminMessage: settings.maintenance.message };
  const resetsAt = indiaDay(now).to;
  if ((await geminiRequestsToday(db, now)) >= settings.ceilings.geminiRequestsPerDay) return { code: "SPEND_CEILING", message: AI_PAUSE_MESSAGES.PAUSED_TODAY, ceiling: "gemini_requests_day", resetsAt };
  if ((await spendInrToday(db, now)) >= settings.ceilings.spendInrPerDay) return { code: "SPEND_CEILING", message: AI_PAUSE_MESSAGES.PAUSED_TODAY, ceiling: "spend_inr_day", resetsAt };
  return null;
}

export type AppCeilingName = "elevenlabs_characters_month" | DailyCeiling;

export type AppCeilingUsage = { name: AppCeilingName; used: number; limit: number; percent: number; period: "month" | "day"; resetsAt: string };

/** I10 (F36, lean): the app's usage against each app limit, and the videos made this India day (no limit). */
export type AppTodayUsage = { ceilings: AppCeilingUsage[]; videosToday: number; resetsAt: string };

const percentOf = (used: number, limit: number) => (limit <= 0 ? 100 : Math.round((used / limit) * 1000) / 10);

export async function appTodayUsage(db: Db, now: Date = new Date()): Promise<AppTodayUsage> {
  const { from, to } = indiaDay(now);
  const [settings, voice, gemini, spend, videos] = await Promise.all([
    readSettings(db),
    readUsageCount(db, APP_USAGE_OWNER_ID, "appVoiceChars", APP_USAGE_TIMEZONE, now),
    geminiRequestsToday(db, now),
    spendInrToday(db, now),
    // New videos only: a caption fix renders again with an override set (F25), which is not a new video.
    db.collection(RENDERS_COLLECTION).countDocuments({ status: "ready", captionOverrideSetId: null, readyAt: { $gte: from, $lt: to } }),
  ]);
  const monthResetsAt = usageCounterPeriod("appVoiceChars", APP_USAGE_TIMEZONE, now).resetsAt.toISOString();
  const day = to.toISOString();
  const line = (name: AppCeilingName, used: number, limit: number, period: "month" | "day", resetsAt: string): AppCeilingUsage => ({ name, used, limit, percent: percentOf(used, limit), period, resetsAt });
  return {
    ceilings: [
      line("elevenlabs_characters_month", voice, settings.ceilings.elevenLabsCharactersPerMonth, "month", monthResetsAt),
      line("gemini_requests_day", gemini, settings.ceilings.geminiRequestsPerDay, "day", day),
      line("spend_inr_day", spend, settings.ceilings.spendInrPerDay, "day", day),
    ],
    videosToday: videos,
    resetsAt: day,
  };
}
