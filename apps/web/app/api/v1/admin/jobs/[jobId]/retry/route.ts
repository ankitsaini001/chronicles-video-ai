import {
  adminJobOwner,
  adminJobRetriedAudit,
  API_RATE_LIMITS,
  assertLanguageEnabled,
  getAdminJob,
  getOwnedPost,
  getOwnedProject,
  IdempotencyLockLostError,
  postIdOfJob,
  postRetryMode,
  ProjectActionError,
  retryCaptionJob,
  retryGenerateJob,
  retryPlanJob,
  retryPost,
  retryReviseJob,
  toAdminJobResource,
  type JobDocument,
} from "@bytereel/db";
import { adminRetryError, EmptyBodySchema, toAdminProblem } from "@/lib/admin/api";
import { assertAiWorkAllowed } from "@/lib/api/ai-pause";
import { apiRoute } from "@/lib/api/server";
import { API_MESSAGES, ApiProblem, ApiResult } from "@/lib/api/v1";
import { assertPlanJobsReady, toApiProblem } from "@/lib/plan/api";
import { sendPlanEvent } from "@/lib/plan/jobs";
import { assertPublishReady } from "@/lib/publish/api";
import { assertCaptionJobsReady, assertGenerateReady } from "@/lib/video/api";

// I9 POST /api/v1/admin/jobs/{jobId}/retry (docs/API.md §14.9, F36): an admin's Retry on Admin → Jobs.
// ADMINS ONLY (`access: "admin"`), the shared admin counter, Idempotency-Key required (a double-click
// replays the first answer: one job), body `{}`.
// The SAME rules as the creator's own Try again: the job's own retry function runs for the job's owner
// (E2: retryPlanJob / retryReviseJob / retryGenerateJob / retryCaptionJob, with the approval re-check and the
// voice limit; a publish job: H6's retryPost with the full publish re-check). Before that: the owner's
// account must be active (409 INVALID_STATE `owner_not_active`), a publish that may already be on Instagram
// is left to the creator's Check again (409 INVALID_STATE `check_needed`), and storyboard, change and
// video jobs are refused while new AI / video work is paused (503 MAINTENANCE / SPEND_CEILING). Audit
// `admin.job_retried` (actor: the admin) in the retry's own transaction. After the commit the job's
// event goes to Inngest. Answer 202 AdminJob. Errors: 400 · 403 · 404 · 409 INVALID_STATE /
// JOB_ALREADY_RUNNING / APPROVAL_REQUIRED / APPROVAL_STALE / INSTAGRAM_* · 429 QUOTA_EXCEEDED · 503.

const NOT_FOUND = "We couldn't find this job.";

export async function POST(request: Request, { params }: { params: Promise<{ jobId: string }> }): Promise<Response> {
  const { jobId } = await params;
  return apiRoute({
    access: "admin",
    rateLimit: API_RATE_LIMITS.adminPerUser,
    body: EmptyBodySchema,
    idempotent: true,
    handle: async ({ db, user, idempotencyLock }) => {
      let job: JobDocument;
      try {
        job = await getAdminJob(db, jobId);
      } catch (error) {
        return toAdminProblem(error);
      }
      const owner = await adminJobOwner(db, job);
      if (!owner) return toApiProblem(new ProjectActionError("NOT_FOUND", NOT_FOUND));
      if (owner.status !== "active") throw new ApiProblem(409, "INVALID_STATE", "This creator's account isn't active, so their jobs can't be retried.", { reason: "owner_not_active" });
      const ownerId = job.ownerId.toHexString();
      const project = await getOwnedProject(db, ownerId, job.projectId.toHexString());
      if (!project) return toApiProblem(new ProjectActionError("NOT_FOUND", NOT_FOUND));
      const extras = { ownerEmail: owner.email, projectTitle: project.title };
      const alsoInTransaction = adminJobRetriedAudit(db, user.id);
      const lost = (error: unknown) => {
        if (error instanceof IdempotencyLockLostError) throw new ApiProblem(409, "IDEMPOTENCY_IN_PROGRESS", API_MESSAGES.IDEMPOTENCY_IN_PROGRESS);
        // Review N10: a race with the creator is told in admin words.
        return toApiProblem(adminRetryError(error));
      };

      if (job.type === "publish") {
        assertPublishReady();
        const postId = postIdOfJob(job);
        const post = postId ? await getOwnedPost(db, ownerId, postId.toHexString()) : null;
        if (!post) return toApiProblem(new ProjectActionError("NOT_FOUND", NOT_FOUND));
        if ((await postRetryMode(db, post)) === "check") {
          throw new ApiProblem(409, "INVALID_STATE", "This post may already be on Instagram, so it can't be retried here. The creator can use Check again on the post.", { reason: "check_needed" });
        }
        let out;
        try {
          out = await retryPost(db, { ownerId, postId: post._id.toHexString(), idempotencyLock, alsoInTransaction, respond: (o) => ({ status: 202, body: toAdminJobResource(o.job, extras) }) });
        } catch (error) {
          return lost(error);
        }
        await sendPlanEvent(db, out.job);
        return new ApiResult(202, toAdminJobResource(out.job, extras));
      }

      if (job.type === "generate" || job.type === "caption") {
        try {
          assertLanguageEnabled(project.language);
        } catch (error) {
          toApiProblem(error);
        }
      }
      // Caption fixes call no AI service, so they aren't paused (the same rule as E2 and F4).
      if (job.type !== "caption") await assertAiWorkAllowed(db);
      const voice = job.type === "generate" ? assertGenerateReady() : null;
      if (job.type === "caption") assertCaptionJobsReady();
      else if (job.type !== "generate") assertPlanJobsReady();
      const respond = (j: JobDocument) => ({ status: 202, body: toAdminJobResource(j, extras) });
      const common = { ownerId, jobId: job._id.toHexString(), idempotencyLock, alsoInTransaction, respond };
      let retried: JobDocument;
      try {
        retried =
          job.type === "generate" && voice
            ? await retryGenerateJob(db, { ...common, timezone: owner.timezone, voice })
            : job.type === "caption"
              ? await retryCaptionJob(db, common)
              : job.type === "revise"
                ? await retryReviseJob(db, common)
                : await retryPlanJob(db, common);
      } catch (error) {
        return lost(error);
      }
      await sendPlanEvent(db, retried);
      return new ApiResult(202, toAdminJobResource(retried, extras));
    },
  })(request);
}
