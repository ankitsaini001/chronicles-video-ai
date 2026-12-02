import { SITE } from "../site";

// The words people see for each sign-up / login problem (docs/API.md §3.2). One place, used by the
// server (error bodies) and by the forms. Safe to import in the browser (no server code here).

export const AUTH_MESSAGES = {
  NOT_ALLOWLISTED: `${SITE.name} is in private beta — request access`,
  USER_ALREADY_EXISTS: "An account with this email already exists. Log in instead.",
  PASSWORD_LENGTH: "Use 8 to 128 characters.",
  INVALID_EMAIL: "Enter a valid email address.",
  INVALID_NAME: "Enter your name (up to 80 characters).",
  PASSWORDS_DIFFERENT: "The two passwords don't match.",
  INVALID_EMAIL_OR_PASSWORD: "Email or password is incorrect",
  /** F34: correct password, but an admin suspended the account (the email is the contact address itself). */
  ACCOUNT_SUSPENDED: `Your account is suspended. Contact us at ${SITE.contactEmail}.`,
  /** F33: correct password, but the account was deleted (status `deleting`, within the 30 days). */
  ACCOUNT_CLOSED: `This account was closed. To restore it within 30 days, contact the ${SITE.name} team.`,
  /** F33 A5: the current password is wrong. */
  INVALID_PASSWORD: "Your current password is incorrect.",
  TOO_MANY_ATTEMPTS: "Too many attempts. Please wait 15 minutes and try again.",
  /** F35 A7: over 10 per IP in an hour. */
  TOO_MANY_RESET_REQUESTS: "Too many reset requests. Please wait an hour and try again.",
  /** F35 A7: over the per-address limit (Admin → Settings, default 3 in 24 hours); the same for known and unknown emails. */
  TOO_MANY_RESET_REQUESTS_EMAIL: "Too many reset requests for this email. Please try again tomorrow.",
  /** F35 A7: an admin set the daily limit of reset emails to 0 (Admin → Settings). Doesn't depend on the email typed. */
  EMAIL_RESET_OFF: `Password reset by email is switched off for now. Contact us at ${SITE.contactEmail}.`,
  /** F35 A7: no RESEND_API_KEY (and no outbox): nothing is sent. Doesn't depend on the email typed. */
  EMAIL_NOT_CONFIGURED: `Password reset by email isn't switched on yet. Contact us at ${SITE.contactEmail}.`,
  /** F35 A7: the app-wide daily limit of reset emails is reached. */
  RESET_EMAIL_DAILY_LIMIT: `Too many reset emails today. Try again tomorrow or contact us at ${SITE.contactEmail}.`,
  /** F35 A6: unknown, used or expired reset link (or an account that can't reset any more). */
  INVALID_TOKEN: "This reset link is invalid or has expired.",
  FORBIDDEN_ORIGIN: "Please reload the page and try again.",
  INVALID_INPUT: "Something in the form isn't right. Please check it and try again.",
  INTERNAL: "Something went wrong on our side. Please try again.",
} as const;

/** Field limits shared by the form and the server (API.md A1). */
export const SIGN_UP_LIMITS = { nameMax: 80, emailMax: 254, passwordMin: 8, passwordMax: 128 } as const;

/** Field limits for log in (API.md A2). */
export const SIGN_IN_LIMITS = { emailMax: 254, passwordMax: 128 } as const;
