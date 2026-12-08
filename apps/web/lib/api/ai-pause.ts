import { aiWorkPause, type AiPause } from "@bytereel/db";
import type { Db } from "mongodb";
import { ApiProblem } from "./v1";

// F36: "is new AI / video work paused?" for the API routes (docs/API.md §10.2, error codes MAINTENANCE and
// SPEND_CEILING). Called by C2 (new storyboard), D5 (change request), D8 (Approve & make video; not when
// approving reuses this version's existing video), E2 (Try again on a storyboard, change or video job), C7
// (brainstorm), H1 (AI caption) and I9 (the admin's Retry of those jobs), right after the request's own
// checks (404, language) and BEFORE anything is counted, saved or sent to an AI service. Viewing,
// downloading, publishing (H2, H6, I9 on a publish job) and caption fixes (F4; no AI service) never call it.
// Everyone is refused alike, staff too (an admin can still open Admin → Settings and switch maintenance off).
// One read of the settings + at most two counts of today's call log; a pre-check, so requests already
// on their way may go slightly over a daily limit (accepted; documented in API.md §10.2).

/** The 503 answer for a pause. `details`: maintenance → { message }; a daily limit → { ceiling, resetsAt }. */
export function pauseProblem(pause: AiPause): ApiProblem {
  if (pause.code === "MAINTENANCE") return new ApiProblem(503, "MAINTENANCE", pause.message, { message: pause.adminMessage });
  return new ApiProblem(503, "SPEND_CEILING", pause.message, { ceiling: pause.ceiling, resetsAt: pause.resetsAt.toISOString() });
}

/** Throws 503 MAINTENANCE / SPEND_CEILING when new AI / video work is paused right now. */
export async function assertAiWorkAllowed(db: Db, now: Date = new Date()): Promise<void> {
  const pause = await aiWorkPause(db, now);
  if (pause) throw pauseProblem(pause);
}
