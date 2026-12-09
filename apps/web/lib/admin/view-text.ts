import { formatNumber, zonedDateTime } from "./format";

// F36 QA: the words of Admin → Jobs and the Today box, kept out of the components so unit tests can read them.
// Safe in the browser: no server code.

const STATE_LABELS: Record<string, string> = { queued: "Waiting to start", running: "Running", succeeded: "Done", failed: "Failed", needs_input: "Needs a change", cancelled: "Cancelled" };

type JobView = { type: string; state: string; updatedAt: string; scheduledFor: string | null; retryable: boolean };

/**
 * QA Q3: the Reason cell of a job without an error. A scheduled post's publish job waiting for its time →
 * "Scheduled for <time>" in the admin's own timezone; any other queued publish job just "Waiting to start"
 * (it sleeps until its time, the stuck rule skips it); a queued or running job of another type adds how long
 * it hasn't moved.
 */
export function jobStatusText(job: Pick<JobView, "type" | "state" | "updatedAt" | "scheduledFor">, now: Date, timezone: string): string {
  if (job.scheduledFor) return `Scheduled for ${zonedDateTime(job.scheduledFor, timezone)}`;
  const label = STATE_LABELS[job.state] ?? job.state;
  if (job.type === "publish" && job.state === "queued") return label;
  if (job.state !== "queued" && job.state !== "running") return label;
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(job.updatedAt).getTime()) / 60_000));
  return `${label} · no update for ${formatNumber(minutes)} min`;
}

/** QA Q3: Retry when the server says it can be retried; "Not retryable now" only on a failed job; nothing on the others. */
export function retryAction(job: Pick<JobView, "state" | "retryable">): "retry" | "not_retryable" | "none" {
  if (job.retryable) return "retry";
  return job.state === "failed" ? "not_retryable" : "none";
}

const SAME_CHECKS = "The same checks as the creator's own Try again";

/** QA N2: what the Retry of this job type checks and uses (the dialog's list). */
export function retryDialogLines(type: string): string[] {
  switch (type) {
    case "plan":
      return [
        `${SAME_CHECKS}: the project must still have AI requests left (the retry uses one).`,
        "A storyboard that failed for a reason a retry can't fix is retried only after the creator changes the idea.",
      ];
    case "revise":
      return [`${SAME_CHECKS}: the storyboard must not have changed since the request, and the project must still have AI requests left (the retry uses one).`];
    case "generate":
      return [`${SAME_CHECKS}: the approved storyboard must still be the current one.`, "Narration that isn't recorded yet counts toward the creator's voice characters this month."];
    case "caption":
      return [`${SAME_CHECKS}: the video must still be the project's current one.`];
    case "publish":
      return [`${SAME_CHECKS}.`, "The video, caption and Instagram account are checked again before anything is posted."];
    default:
      return [`${SAME_CHECKS}.`];
  }
}

/** QA N5: "Resets 1 Jan (UTC)": the ElevenLabs month starts on the 1st at 00:00 UTC. */
export function monthResetText(resetsAt: string): string {
  const d = new Date(resetsAt);
  return `Resets ${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} (UTC)`;
}

/** QA N5: the line under the Today title: when the daily limits reset, and who sets the limits (managers can't). */
export function todayHeaderText(canEditLimits: boolean): string {
  return `Daily limits reset at midnight India time. ${canEditLimits ? "Limits are set in Settings." : "An admin sets these limits."}`;
}
