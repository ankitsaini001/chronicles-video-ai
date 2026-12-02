import { ACCOUNT_MESSAGES, AccountDeletionError, deleteInstagramForDeletion, requestAccountDeletion, type DeletionRequestResource } from "@bytereel/db";
import { verifyPassword } from "better-auth/crypto";
import type { Db } from "mongodb";
import { ObjectId } from "mongodb";
import { ApiProblem, ApiResult, type IdempotencyLock } from "../api/v1";
import type { DeleteAccountBody } from "./delete-account-body";
import { getAuth } from "../auth/server";
import { sendJobCancelled } from "../plan/jobs";

// B3 DELETE /api/v1/me (API.md B3, F33; DATABASE.md §6.7): the creator deletes their account.
// Order: the strict body ("DELETE" typed) → the password (re-authentication, checked against the
// scrypt hash in `account`) → ONE transaction in packages/db (`requestAccountDeletion`: refused while
// a post is being published; status `deleting`, sessions gone, open posts cancelled, jobs asked to
// stop, the 30-day request) → after the commit: the Instagram connection document is deleted (Meta's
// rule) and the cancelled waiting publish jobs get their `job.cancelled` event. Answer 202 with the
// session cookie cleared. A wrong password is 403 FORBIDDEN `wrong_password`. F34 round 2: the last active
// admin is refused 409 INVALID_STATE `last_admin` ("You're the only admin. Make someone else an admin first.").

const REFUSAL_REASONS = { POST_IN_FLIGHT: "post_publishing", NOT_ACTIVE: "not_active", LAST_ADMIN: "last_admin" } as const;

/** True when `password` is this user's password (their Better Auth `credential` account). */
export async function isCorrectPassword(db: Db, userId: string, password: string): Promise<boolean> {
  if (!/^[0-9a-f]{24}$/.test(userId)) return false;
  const account = await db.collection<{ password?: string }>("account").findOne({ userId: new ObjectId(userId), providerId: "credential" }, { projection: { password: 1 } });
  if (typeof account?.password !== "string") return false;
  return verifyPassword({ hash: account.password, password });
}

/** Set-Cookie values that remove the session cookie in the browser (same name and attributes Better Auth uses). */
export async function clearedSessionCookies(): Promise<[string, string][]> {
  const context = await getAuth().$context;
  const name = context.authCookies.sessionToken.name;
  const secure = name.startsWith("__Secure-") ? "; Secure" : "";
  return [["Set-Cookie", `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`]];
}

export async function deleteAccount(
  db: Db,
  input: { userId: string; body: DeleteAccountBody; idempotencyLock: IdempotencyLock | null },
  log: (message: string) => void = (m) => console.error(m),
): Promise<ApiResult> {
  if (!(await isCorrectPassword(db, input.userId, input.body.password))) {
    throw new ApiProblem(403, "FORBIDDEN", ACCOUNT_MESSAGES.WRONG_PASSWORD, { reason: "wrong_password" });
  }
  let result;
  try {
    result = await requestAccountDeletion(db, { ownerId: input.userId, idempotencyLock: input.idempotencyLock });
  } catch (error) {
    if (error instanceof AccountDeletionError) {
      throw new ApiProblem(409, "INVALID_STATE", error.message, { reason: REFUSAL_REASONS[error.code] });
    }
    throw error;
  }
  // After the commit (never inside the transaction). A failure here is retried by the daily job.
  await deleteInstagramForDeletion(db, input.userId).catch((error: unknown) => log(`Account deletion: the Instagram connection was not deleted yet (the daily job tries again): ${error instanceof Error ? error.message : String(error)}`));
  for (const jobId of result.cancelledJobIds) await sendJobCancelled(jobId.toHexString());
  const answer: DeletionRequestResource = result.answer;
  return new ApiResult(202, answer, await clearedSessionCookies());
}
