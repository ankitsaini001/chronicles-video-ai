import { appTodayUsage, readSettings, resetEmailDay, resetEmailsSentToday, type AppSettings, type AppTodayUsage } from "@bytereel/db";
import type { Db } from "mongodb";

// I11 (F35, the emails section of the global settings): the settings plus today's count of reset emails, so
// Admin → Settings can show "Sent today: N of M" (India day). Server only; the admin page and the route share it.
// F36: all sections, plus the app's usage against each app limit (`appToday`, the I10 numbers) for the
// "Used today" lines under the app-wide limits.

export type AdminSettingsView = AppSettings & {
  /** Reset emails sent this India day (read only) and when the day ends. */
  resetEmailsToday: { sent: number; resetsAt: string };
  /** F36: the app's usage against each app limit (read only, as I10). */
  appToday: AppTodayUsage;
};

export async function loadAdminSettings(db: Db, now: Date = new Date()): Promise<AdminSettingsView> {
  const [settings, sent, appToday] = await Promise.all([readSettings(db), resetEmailsSentToday(db, now), appTodayUsage(db, now)]);
  return { ...settings, resetEmailsToday: { sent, resetsAt: resetEmailDay(now).endsAt.toISOString() }, appToday };
}
