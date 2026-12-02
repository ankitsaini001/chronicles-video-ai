import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EmailConfig } from "./config";

// Sending one email (F35, server only). No email library: Resend is one HTTPS call
// (https://resend.com/docs/api-reference/emails/send-email). The outbox writes the email as files instead.
// Never log the recipient, the subject's link or the body: a failure is reported only by its HTTP status and
// Resend's error name (its error MESSAGE can contain an email address, so it is never read into a log).

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export const RESEND_URL = "https://api.resend.com/emails";
/** Give up on Resend after this long (the email is sent after the answer, so nobody waits for it). */
export const RESEND_TIMEOUT_MS = 15_000;

/** A failed send. `status` is null when Resend could not be reached; `kind` is Resend's error name. */
export class EmailSendError extends Error {
  override name = "EmailSendError";
  constructor(
    readonly status: number | null,
    readonly kind: string,
  ) {
    super(`Email not sent (${status === null ? "no answer" : `HTTP ${status}`}, ${kind}).`);
  }
}

export async function sendEmail(config: EmailConfig, message: EmailMessage, deps: { fetch?: typeof fetch; now?: Date } = {}): Promise<void> {
  if (config.mode === "off") throw new EmailSendError(null, "not_configured");
  if (config.mode === "outbox") return writeToOutbox(config.dir, config.from, message, deps.now ?? new Date());

  const doFetch = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", "User-Agent": "app-mailer/1.0" },
      body: JSON.stringify({ from: config.from, to: [message.to], subject: message.subject, text: message.text, html: message.html }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      redirect: "error",
    });
  } catch (error) {
    throw new EmailSendError(null, (error as { name?: string }).name === "TimeoutError" ? "timeout" : "network_error");
  }
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as { name?: unknown } | null;
  const kind = typeof body?.name === "string" && /^[a-z_]{1,60}$/.test(body.name) ? body.name : "error";
  throw new EmailSendError(response.status, kind);
}

/**
 * The local outbox: `<time>-<random>.txt` (To / From / Subject + the text part) and `.html` (the HTML part)
 * in `dir`, readable only by this user. For your own test and the automated e2e; never in production.
 */
async function writeToOutbox(dir: string, from: string, message: EmailMessage, now: Date): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = `${now.toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;
  const headers = [`To: ${message.to}`, `From: ${from}`, `Subject: ${message.subject}`, `Date: ${now.toUTCString()}`].join("\n");
  await writeFile(path.join(/*turbopackIgnore: true*/ dir, `${name}.html`), message.html, { mode: 0o600 });
  // The .txt is written last: a reader that sees it knows the .html is there too.
  await writeFile(path.join(/*turbopackIgnore: true*/ dir, `${name}.txt`), `${headers}\n\n${message.text}`, { mode: 0o600 });
}
