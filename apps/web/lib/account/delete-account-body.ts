import { ACCOUNT_MESSAGES } from "@bytereel/db";
import { z } from "zod";

// B3's request body (API.md B3, F33), kept apart from the server code so tests and the page can use it.

export const DeleteAccountBodySchema = z.strictObject({
  password: z.string({ error: "enter your password" }).min(1, { error: "enter your password" }).max(128, { error: "must be at most 128 characters" }),
  confirm: z.literal("DELETE", { error: ACCOUNT_MESSAGES.CONFIRM }),
});

export type DeleteAccountBody = z.infer<typeof DeleteAccountBodySchema>;

/** The Idempotency-Key fingerprint without the password (no hash of a password is ever stored). */
export function deleteAccountFingerprint(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
  const { password: _password, ...rest } = body as Record<string, unknown>;
  return rest;
}
