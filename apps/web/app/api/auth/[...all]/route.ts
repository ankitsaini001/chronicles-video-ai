import {
  AUTH_RATE_LIMITS,
  cancelResetLink,
  createEmailResetLink,
  findResetEmailRecipient,
  getDb,
  getLoginLock,
  hitRateLimit,
  readDbConfig,
  readSettingsOrDefaults,
  recordFailedLogin,
  recordResetEmailSent,
  recordSuccessfulLogin,
  releaseResetEmail,
  reserveResetEmail,
  resetEmailDay,
  resetEmailsSentToday,
  resetPasswordWithToken,
  retireOlderResetLinks,
} from "@bytereel/db";
import { after } from "next/server";
import { readAuthConfig } from "@/lib/auth/config";
import { authError, handleAuthRequest } from "@/lib/auth/handler";
import { AUTH_MESSAGES } from "@/lib/auth/messages";
import { sendPasswordResetEmail } from "@/lib/auth/password-reset";
import { getAuth } from "@/lib/auth/server";
import { toSessionUser } from "@/lib/auth/session";
import { readEmailConfig } from "@/lib/email/config";
import { sendEmail } from "@/lib/email/send";

// Better Auth's endpoints (docs/API.md §3). lib/auth/handler.ts lets through only the 7 documented
// ones and runs our checks first (Origin, strict bodies, rate limits, account lock).
// F35: A7 (ask for a reset email) and A6 (set a new password) are answered by the handler itself with the
// functions below; the email is looked up and sent after the answer (Next's after()).

async function handle(request: Request): Promise<Response> {
  const db = readDbConfig(process.env);
  const settings = readAuthConfig(process.env);
  if (!db.ok || !settings.ok) return authError(500, "INTERNAL", AUTH_MESSAGES.INTERNAL);
  const database = getDb(db.config);
  const appOrigin = settings.config.appOrigin;
  return handleAuthRequest(request, {
    appOrigins: [appOrigin],
    forward: (r) => getAuth().handler(r),
    hitSignUpLimit: (ip) => hitRateLimit(database, AUTH_RATE_LIMITS.signUpPerIp, ip),
    hitSignInIpLimit: (ip) => hitRateLimit(database, AUTH_RATE_LIMITS.signInPerIp, ip),
    hitSignInEmailLimit: (email) => hitRateLimit(database, AUTH_RATE_LIMITS.signInPerEmail, email),
    hitGetSessionLimit: (ip) => hitRateLimit(database, AUTH_RATE_LIMITS.getSessionPerIp, ip),
    getSessionUserId: async (r) => toSessionUser(await getAuth().api.getSession({ headers: r.headers }))?.id ?? null,
    hitChangePasswordLimit: (userId) => hitRateLimit(database, AUTH_RATE_LIMITS.changePasswordPerUser, userId),
    passwordReset: {
      emailConfigured: () => readEmailConfig(process.env).config.mode !== "off",
      hitEmailIpLimit: (ip) => hitRateLimit(database, AUTH_RATE_LIMITS.resetEmailPerIp, ip),
      // Read directly on every A7 request (no cache: A7 is rare), so a saved change applies at once.
      emailSettings: async () => (await readSettingsOrDefaults(database)).emails,
      hitEmailLimit: (email, limit) => hitRateLimit(database, { ...AUTH_RATE_LIMITS.resetEmailPerEmail, limit }, email),
      sentToday: async () => ({ sent: await resetEmailsSentToday(database), endsAt: resetEmailDay(new Date()).endsAt }),
      sendResetEmailLater: (email) =>
        after(async () => {
          const { config } = readEmailConfig(process.env);
          await sendPasswordResetEmail(email, {
            findRecipient: (e) => findResetEmailRecipient(database, e),
            // The daily limit read again NOW (review S2): switched to 0 or lowered since the request → nothing sent.
            reserve: async () => reserveResetEmail(database, new Date(), (await readSettingsOrDefaults(database)).emails.resetPerDayApp),
            release: (key) => releaseResetEmail(database, key),
            createLink: (userId) => createEmailResetLink(database, { userId }),
            cancelLink: (rowId) => cancelResetLink(database, rowId),
            retireOlderLinks: (userId, keepRowId) => retireOlderResetLinks(database, { userId, keepRowId }),
            recordSent: (userId) => recordResetEmailSent(database, { userId }),
            send: (message) => sendEmail(config, message),
            appOrigin,
            logError: (message, error) => console.error(message, ...(error === undefined ? [] : [error])),
          });
        }),
      hitResetIpLimit: (ip) => hitRateLimit(database, AUTH_RATE_LIMITS.resetPasswordPerIp, ip),
      resetPassword: async (token, newPassword) => {
        // Better Auth's own password hasher (scrypt, the same settings as sign-up), before the transaction.
        const passwordHash = await (await getAuth().$context).password.hash(newPassword);
        return (await resetPasswordWithToken(database, { token, passwordHash })).ok;
      },
    },
    loginGuard: {
      getLock: (email) => getLoginLock(database, email),
      recordFailure: (email) => recordFailedLogin(database, email),
      recordSuccess: (email) => recordSuccessfulLogin(database, email),
    },
    // Vercel sets VERCEL=1 and writes X-Forwarded-For itself.
    trustForwardedFor: process.env.VERCEL === "1",
  });
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
