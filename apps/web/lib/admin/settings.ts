import { readSettings, resetEmailDay, resetEmailsSentToday, type AppSettings } from "@bytereel/db";
import type { Db } from "mongodb";

// I11 (F35, the emails section of the global settings): the settings plus today's count of reset emails, so
// Admin → Settings can show "Sent today: N of M" (India day). Server only; the admin page and the route share it.

export type AdminSettingsView = AppSettings & {
  /** Reset emails sent this India day (read only) and when the day ends. */
  resetEmailsToday: { sent: number; resetsAt: string };
};

export async function loadAdminSettings(db: Db, now: Date = new Date()): Promise<AdminSettingsView> {
  const [settings, sent] = await Promise.all([readSettings(db), resetEmailsSentToday(db, now)]);
  return { ...settings, resetEmailsToday: { sent, resetsAt: resetEmailDay(now).endsAt.toISOString() } };
}
