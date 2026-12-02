import { DEFAULT_TIMEZONE, isStaffRole, isValidTimezone, toUserRole, type UserRole } from "@bytereel/db";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { getAuth } from "./server";

// "Who is signed in?" for pages (server code only; Next.js "Data Access Layer" pattern, see
// node_modules/next/dist/docs/01-app/02-guides/authentication.md).
// The session is read from the `session` collection on EVERY request (Better Auth's cookie cache is
// off), so after logging out, or after an admin removes a session, the name disappears at once.
// Checking only that a cookie exists is never enough: a page that needs login calls requireUser().

/**
 * What server code may use about the signed-in user (profile and defaults, API.md §11.3 `Me`).
 * Never the login-protection fields (failedLoginCount, lockedUntil, lastLoginAt). Pages pass only
 * the fields a component needs to client components.
 */
export type SessionUser = {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  /** IANA timezone; an unknown value reads as Asia/Kolkata. */
  timezone: string;
  defaultLanguage: Language;
  defaultVoiceGender: VoiceGender;
  /** ISO-8601 UTC. */
  createdAt: string;
};

/** creator | manager | admin (packages/db/src/roles.ts; F34). */
export type { UserRole };
export type Language = "en" | "hi" | "hinglish";
export type VoiceGender = "female" | "male";

// Same values as LANGUAGES in packages/pipeline/src/contracts/common.ts (API.md §11.1); the web app
// doesn't depend on the pipeline package, so they are repeated here.
const LANGUAGES: readonly Language[] = ["en", "hi", "hinglish"];
const VOICE_GENDERS: readonly VoiceGender[] = ["female", "male"];

export const LOGIN_PATH = "/login";
export const AFTER_LOGIN_PATH = "/dashboard";

/**
 * The signed-in user, or null when signed out. Throws if the database can't be reached.
 * `cache` makes the header and the page share one database read per request.
 */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const requestHeaders = await headers();
  return toSessionUser(await getAuth().api.getSession({ headers: requestHeaders }));
});

/**
 * The page-safe user from a Better Auth session, or null. Every server-side session read requires
 * `status: "active"` (API.md §3.1): a session that still exists for a suspended or deleting user
 * (e.g. one created before the status changed) counts as signed out.
 */
export function toSessionUser(session: { user: BetterAuthUser } | null | undefined): SessionUser | null {
  if (!session || session.user.status !== "active") return null;
  const u = session.user;
  // Values the server set at sign-up; anything unexpected falls back to the safe default
  // (an unknown role reads as "creator", never "manager" or "admin"). Read fresh on every request (the
  // cookie cache is off), so a role change (I16) counts from the user's next request, no logout needed.
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: toUserRole(u.role),
    timezone: typeof u.timezone === "string" && isValidTimezone(u.timezone) ? u.timezone : DEFAULT_TIMEZONE,
    defaultLanguage: LANGUAGES.find((l) => l === u.defaultLanguage) ?? "en",
    defaultVoiceGender: VOICE_GENDERS.find((g) => g === u.defaultVoiceGender) ?? "female",
    createdAt: toIso(u.createdAt),
  };
}

type BetterAuthUser = {
  id: string;
  name: string;
  email: string;
  status?: unknown;
  role?: unknown;
  timezone?: unknown;
  defaultLanguage?: unknown;
  defaultVoiceGender?: unknown;
  createdAt?: unknown;
};

function toIso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(typeof value === "string" || typeof value === "number" ? value : NaN);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

/**
 * For public pages (home header, /login, /signup): if the database can't be reached, show the
 * signed-out view instead of an error page.
 */
export async function getSessionUserOrNull(): Promise<SessionUser | null> {
  // Read outside the try: Next.js uses an exception here to mark the page as per-request.
  await headers();
  try {
    return await getSessionUser();
  } catch (error) {
    console.error("Could not read the session:", error instanceof Error ? error.message : error);
    return null;
  }
}

/** For pages that need login: the signed-in user, or a redirect to /login. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect(LOGIN_PATH);
  return user;
}

/** F34: manager or admin (the roles that may open /admin). */
export function isStaff(user: Pick<SessionUser, "role"> | null | undefined): boolean {
  return user ? isStaffRole(user.role) : false;
}

/**
 * F34 /admin: the signed-in staff member (manager or admin), or the normal "Page not found" for everyone
 * else (creators and signed-out visitors), so nobody learns the page exists (founder decision 2).
 */
export async function requireStaffOrNotFound(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user || !isStaff(user)) notFound();
  return user;
}

/** For /login and /signup: already signed in → straight to My videos. */
export async function redirectIfSignedIn(): Promise<void> {
  if (await getSessionUserOrNull()) redirect(AFTER_LOGIN_PATH);
}
