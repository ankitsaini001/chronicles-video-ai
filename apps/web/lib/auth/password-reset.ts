import type { ObjectId } from "mongodb";
import { passwordResetEmail } from "../email/reset-email";
import type { EmailMessage } from "../email/send";

// F35 A7, the part that runs AFTER the answer has been sent (Next's after()), so neither the answer nor its
// timing tells whether the email has an account. Kept free of Next.js and of the database (the route passes
// the real functions; the tests pass stand-ins).
//   1. Only an `active` or `suspended` account gets an email (an unknown email or a `deleting` one: nothing).
//   2. One of today's places under the app-wide daily cap is taken (none left: nothing is sent).
//   3. A new link is saved, then the email is sent. Only once it is sent are the user's OLDER links deleted
//      (review NICE 3). If sending fails (a Resend timeout too), only the new link is removed and the place
//      given back (the cap counts sent emails only): an older link, e.g. the admin's, keeps working.
//   4. Sent: audit `user.password_reset_email_sent` (no address, no token).
// Logs never contain the email address, the token or the link.

export interface ResetEmailDeps {
  findRecipient: (email: string) => Promise<{ id: ObjectId } | null>;
  reserve: () => Promise<{ ok: true; key: string } | { ok: false }>;
  release: (key: string) => Promise<void>;
  createLink: (userId: ObjectId) => Promise<{ token: string; expiresAt: Date; rowId: ObjectId } | null>;
  cancelLink: (rowId: ObjectId) => Promise<void>;
  /** After a successful send: the user's other reset links are deleted (one live link). */
  retireOlderLinks: (userId: ObjectId, keepRowId: ObjectId) => Promise<void>;
  recordSent: (userId: ObjectId) => Promise<void>;
  send: (message: EmailMessage) => Promise<void>;
  /** The app's own address (BETTER_AUTH_URL's origin): the link is <appOrigin>/reset-password?token=… */
  appOrigin: string;
  logError: (message: string, error?: unknown) => void;
}

export type ResetEmailOutcome = "sent" | "no_account" | "daily_limit" | "failed";

export function resetPageUrl(appOrigin: string, token: string): string {
  const url = new URL("/reset-password", appOrigin);
  url.searchParams.set("token", token);
  return url.toString();
}

export async function sendPasswordResetEmail(email: string, deps: ResetEmailDeps): Promise<ResetEmailOutcome> {
  try {
    const recipient = await deps.findRecipient(email);
    if (!recipient) return "no_account";
    const place = await deps.reserve();
    if (!place.ok) {
      deps.logError("Password reset email not sent: the daily limit of reset emails is reached.");
      return "daily_limit";
    }
    let link: Awaited<ReturnType<ResetEmailDeps["createLink"]>> = null;
    try {
      link = await deps.createLink(recipient.id);
      if (!link) {
        await deps.release(place.key);
        return "no_account";
      }
      await deps.send({ to: email, ...passwordResetEmail(resetPageUrl(deps.appOrigin, link.token)) });
    } catch (error) {
      if (link) await deps.cancelLink(link.rowId).catch(() => undefined);
      await deps.release(place.key).catch(() => undefined);
      deps.logError("Password reset email not sent.", errorSummary(error));
      return "failed";
    }
    await deps.retireOlderLinks(recipient.id, link.rowId).catch((error: unknown) => deps.logError("Password reset email sent, but the older reset links could not be deleted.", errorSummary(error)));
    await deps.recordSent(recipient.id).catch((error: unknown) => deps.logError("Password reset email sent, but the audit entry could not be saved.", errorSummary(error)));
    return "sent";
  } catch (error) {
    deps.logError("Password reset email not sent.", errorSummary(error));
    return "failed";
  }
}

/**
 * A short description that can't hold the address or the token: EmailSendError's own message (HTTP status +
 * Resend's error name); anything else only its name and code (a database message can quote the values).
 */
function errorSummary(error: unknown): string {
  if (error instanceof Error && error.name === "EmailSendError") return error.message;
  if (!(error instanceof Error)) return "unknown error";
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" || typeof code === "string" ? `${error.name} (code ${String(code)})` : error.name;
}
