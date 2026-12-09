import { countUnreadNotifications, getDb, getInstagramConnection, readDbConfig, readSettings, readUsageCount, usagePeriods, type AppSettings, type InstagramConnectionDocument, type UsageKind } from "@bytereel/db";
import type { SessionUser } from "../auth/session";
import { meInstagram } from "../instagram/connection";

// The `Me` resource (docs/API.md B1, §11.3): what GET /api/v1/me answers and what the app shell
// shows. The route and the shell both call these functions directly (no HTTP call to ourselves),
// so the "Videos today" pill and the API always agree.
//
// What is real today and what arrives later:
// - usage: the limits, reset times and counts are real (`usageCounters`): projects today since
//   F12, videos today and voice characters this month since F23 (counted when a video starts)
// - instagram: real since F28 (the `instagramConnections` status and username; `not_connected`
//   without a connection or after Disconnect)
// - unreadNotifications: real since F32 (unread `notifications`; the bell's dot)
// - maintenance: real since F36 (Admin → Settings → Maintenance mode); the limits too (F36: the
//   numbers come from the same settings document, read on every request: no cache)

export type Usage = { used: number; limit: number; resetsAt: string | null };

export type UsageSet = { videosToday: Usage; projectsToday: Usage; voiceCharactersThisMonth: Usage };

export type Me = {
  id: string;
  name: string;
  email: string;
  role: SessionUser["role"];
  timezone: string;
  defaultLanguage: SessionUser["defaultLanguage"];
  defaultVoiceGender: SessionUser["defaultVoiceGender"];
  createdAt: string;
  usage: UsageSet;
  instagram: { status: "not_connected" | "active" | "expired" | "revoked" | "error"; username: string | null };
  unreadNotifications: number;
  maintenance: { active: boolean; message: string | null };
};

/** Reads one of this user's usage counts for the current period (the real one reads `usageCounters`). */
export type UsageReader = (user: Pick<SessionUser, "id" | "timezone">, now: Date, kind: UsageKind) => Promise<number>;

/** Reads the global settings (F36: the limits and maintenance mode; the real one reads `settings`). */
export type SettingsReader = () => Promise<Pick<AppSettings, "limits" | "maintenance">>;

const readAppSettings: SettingsReader = () => {
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(settings.problems.join(" "));
  return readSettings(getDb(settings.config));
};

const readUsage: UsageReader = (user, now, kind) => {
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(settings.problems.join(" "));
  return readUsageCount(getDb(settings.config), user.id, kind, user.timezone, now);
};

/** Reads this user's Instagram connection (the real one reads `instagramConnections`). */
export type InstagramReader = (userId: string) => Promise<(Pick<InstagramConnectionDocument, "status" | "username"> & { tokenExpiresAt?: Date }) | null>;

/** Counts this user's unread notifications (the real one reads `notifications`; F32). */
export type UnreadReader = (userId: string) => Promise<number>;

const readUnread: UnreadReader = (userId) => {
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(settings.problems.join(" "));
  return countUnreadNotifications(getDb(settings.config), userId);
};

const readInstagram: InstagramReader = (userId) => {
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(settings.problems.join(" "));
  return getInstagramConnection(getDb(settings.config), userId);
};

/** This user's usage against the limits, with reset times in the user's timezone. */
export async function getUsage(
  user: Pick<SessionUser, "id" | "timezone">,
  now: Date = new Date(),
  read: UsageReader = readUsage,
  settings: SettingsReader | Pick<AppSettings, "limits"> = readAppSettings,
): Promise<UsageSet> {
  const periods = usagePeriods(user.timezone, now);
  const [videos, projects, voiceChars, current] = await Promise.all([
    read(user, now, "videos"),
    read(user, now, "projects"),
    read(user, now, "voiceChars"),
    typeof settings === "function" ? settings() : settings,
  ]);
  const { limits } = current;
  return {
    videosToday: { used: videos, limit: limits.videosPerUserPerDay, resetsAt: periods.dayResetsAt.toISOString() },
    projectsToday: { used: projects, limit: limits.projectsPerUserPerDay, resetsAt: periods.dayResetsAt.toISOString() },
    voiceCharactersThisMonth: { used: voiceChars, limit: limits.voiceCharactersPerUserPerMonth, resetsAt: periods.monthResetsAt.toISOString() },
  };
}

/**
 * B1 for the signed-in user. Built field by field from the safe session user, so the
 * login-protection fields (failedLoginCount, lockedUntil, lastLoginAt) can never appear.
 */
export async function getMe(
  user: SessionUser,
  now: Date = new Date(),
  read?: UsageReader,
  instagram: InstagramReader = readInstagram,
  unread: UnreadReader = readUnread,
  settings: SettingsReader = readAppSettings,
): Promise<Me> {
  // One settings read for the limits and maintenance mode, started together with the other reads.
  const reading = settings();
  const [usage, connection, unreadNotifications, current] = await Promise.all([getUsage(user, now, read, () => reading), instagram(user.id), unread(user.id), reading]);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    timezone: user.timezone,
    defaultLanguage: user.defaultLanguage,
    defaultVoiceGender: user.defaultVoiceGender,
    createdAt: user.createdAt,
    usage,
    instagram: meInstagram(connection, now),
    unreadNotifications,
    maintenance: { active: current.maintenance.active, message: current.maintenance.active ? current.maintenance.message : null },
  };
}
