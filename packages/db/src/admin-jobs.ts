import { type Db, type Document, ObjectId } from "mongodb";
import { AdminActionError, ADMIN_PAGE, afterCursor, decodeAdminCursor, encodeAdminCursor, toObjectId } from "./admin-common";
import { readAppLimits } from "./app-limits";
import { AUDIT_LOGS_COLLECTION } from "./collections";
import { canRetryCaptionJob } from "./caption-fixes";
import { canRetryGenerateJob } from "./generate-jobs";
import { canRetryPlanJob, JOBS_COLLECTION, planInputHash, toJobResource, type JobDocument, type JobResource, type JobType, type RetryHook } from "./jobs";
import { isLanguageEnabled } from "./languages";
import { USER_COLLECTION } from "./login-guard";
import { POSTS_COLLECTION, type PostDocument } from "./post-approval";
import { STUCK_JOB_RULES } from "./plan-jobs";
import { PROJECTS_COLLECTION, STORYBOARD_EDIT_STATES, type ProjectDocument } from "./projects";
import { canRetryReviseJob } from "./revisions";
import { DEFAULT_TIMEZONE, isValidTimezone } from "./usage";

// F36 Admin → Jobs (API.md I8, admins only): failed and stuck jobs of every creator, newest first.
// - Filters: `failed` (default), `stuck` (queued or running with no update for 10 minutes or more; a
//   scheduled post's job, which sleeps `queued` until its time, is never "stuck"), `recent` (every job).
//   Optional `type`. Sorted by `updatedAt` desc, `_id` desc; opaque cursors (limit 1–100, 50).
// - Opening the list (the first page only: opening the tab, Refresh, a filter change; never "Load more")
//   first runs the SAME stuck-job rule as the project pages (`settle`, the web app's refreshJob:
//   checkStuckJob + re-sending a lost start event) on the active jobs that have not moved for 10 minutes
//   (at most 50, oldest first; not a scheduled post's sleeping publish job), so a stuck job becomes
//   `failed` and can be retried right away.
// - `wasStuck`: the job failed by the stuck-job rule (its stage error says "(stuck-job rule)"; plan, change,
//   video and caption jobs. A publish job failed by the rule shows the plain "Something went wrong" line and
//   gets no chip).
// - `retryable`: a cheap read-only hint for the Retry button, by the same rules as the creator's Try again
//   (E2 / H6) without the parts that need a transaction (the approval re-check, the voice limit): I9 checks
//   everything again and answers 409 with the reason when something changed.
// - `scheduledFor` (QA Q3): a scheduled post's publish job waiting `queued` for its time → the post's time, so
//   the screen says "Scheduled for …" instead of "no update for N min".
// No new index: `failed`/`stuck` use `state_updatedAt`; `recent` sorts the jobs collection (small in V1).

export const ADMIN_JOB_FILTERS = ["failed", "stuck", "recent"] as const;
export type AdminJobFilter = (typeof ADMIN_JOB_FILTERS)[number];
export const ADMIN_JOB_TYPES: readonly JobType[] = ["plan", "revise", "generate", "caption", "publish"];

/** I8 row: the Job resource plus who and what it belongs to, and the two hints for the screen. */
export type AdminJobResource = JobResource & {
  ownerId: string;
  ownerEmail: string | null;
  projectTitle: string | null;
  inngestRunId: string | null;
  idempotencyKey: string;
  wasStuck: boolean;
  retryable: boolean;
  /** A queued publish job of a scheduled post: the post's time (ISO, UTC); else null. */
  scheduledFor: string | null;
};

/** A job that has not moved for this long may be stuck (the stuck-job rule's shortest limit). */
export const ADMIN_STUCK_AFTER_MS = STUCK_JOB_RULES.runningStaleMs;
/** At most this many active jobs are settled when the list opens. */
export const ADMIN_SETTLE_MAX = 50;

const jobs = (db: Db) => db.collection<JobDocument>(JOBS_COLLECTION);

/** Active jobs with no update since `before`: may be stuck. A scheduled post's publish job sleeps `queued` until its time: waiting, not stuck. */
function quietJobsFilter(before: Date): Document {
  return { state: { $in: ["queued", "running"] }, updatedAt: { $lt: before }, $nor: [{ type: "publish", state: "queued" }] };
}

export function wasStuckJob(job: Pick<JobDocument, "state" | "stages">): boolean {
  return job.state === "failed" && job.stages.some((s) => s.error?.message.includes("stuck-job rule") === true);
}

/**
 * Pure: may an admin's Retry restart this job now? The creator's own Try again rules (E2 / H6) as far as
 * they can be read without a transaction. `planRequestLimit` = the AI requests per project (Settings).
 */
export function adminRetryableNow(job: JobDocument, project: ProjectDocument | null, post: PostDocument | null, planRequestLimit: number): boolean {
  if (!project || project.state === "archived" || project.activeJobId) return false;
  const underLimit = project.planRequestCount < planRequestLimit;
  switch (job.type) {
    case "plan":
      return project.state === "plan_failed" && isLanguageEnabled(project.language) && underLimit && canRetryPlanJob(job, planInputHash(project));
    case "revise":
      return (
        canRetryReviseJob(job) &&
        isLanguageEnabled(project.language) &&
        underLimit &&
        STORYBOARD_EDIT_STATES.includes(project.state) &&
        !!job.inputRef.planVersionId &&
        project.currentPlanVersionId?.equals(job.inputRef.planVersionId) === true
      );
    case "generate":
      return (
        canRetryGenerateJob(job) &&
        isLanguageEnabled(project.language) &&
        !!job.inputRef.planVersionId &&
        project.currentPlanVersionId?.equals(job.inputRef.planVersionId) === true &&
        project.approvedPlanVersionId?.equals(job.inputRef.planVersionId) === true
      );
    case "caption":
      return canRetryCaptionJob(job) && isLanguageEnabled(project.language) && project.state === "video_ready" && !!job.inputRef.renderId && project.currentRenderId?.equals(job.inputRef.renderId) === true;
    case "publish":
      return (
        (job.state === "failed" || job.state === "cancelled") &&
        project.state === "publish_failed" &&
        post?.state === "publish_failed" &&
        post.lastError?.code !== "SCHEDULE_MISSED" &&
        post.jobId?.equals(job._id) === true
      );
    default:
      return false;
  }
}

/** The post a publish job works on. */
export function postIdOfJob(job: Pick<JobDocument, "inputRef" | "result">): ObjectId | null {
  return job.inputRef.postId ?? job.result?.postId ?? null;
}

/** I8 rows for these jobs (owners' emails, project titles, posts read in three queries). */
export async function toAdminJobs(db: Db, docs: JobDocument[]): Promise<AdminJobResource[]> {
  if (docs.length === 0) return [];
  const ownerIds = [...new Map(docs.map((j) => [j.ownerId.toHexString(), j.ownerId])).values()];
  const projectIds = [...new Map(docs.map((j) => [j.projectId.toHexString(), j.projectId])).values()];
  const postIds = docs.map(postIdOfJob).filter((id): id is ObjectId => id !== null);
  const [owners, projects, posts, limits] = await Promise.all([
    db.collection<{ _id: ObjectId; email: string }>(USER_COLLECTION).find({ _id: { $in: ownerIds } }, { projection: { email: 1 } }).toArray(),
    db.collection<ProjectDocument>(PROJECTS_COLLECTION).find({ _id: { $in: projectIds } }).toArray(),
    postIds.length ? db.collection<PostDocument>(POSTS_COLLECTION).find({ _id: { $in: postIds } }, { projection: { state: 1, jobId: 1, lastError: 1, scheduledAt: 1 } }).toArray() : Promise.resolve([] as PostDocument[]),
    readAppLimits(db),
  ]);
  const emailOf = new Map(owners.map((u) => [u._id.toHexString(), u.email]));
  const projectOf = new Map(projects.map((p) => [p._id.toHexString(), p]));
  const postOf = new Map(posts.map((p) => [p._id.toHexString(), p]));
  return docs.map((job) => {
    const project = projectOf.get(job.projectId.toHexString()) ?? null;
    const postId = postIdOfJob(job);
    const post = postId ? (postOf.get(postId.toHexString()) ?? null) : null;
    return {
      ...toJobResource(job),
      ownerId: job.ownerId.toHexString(),
      ownerEmail: emailOf.get(job.ownerId.toHexString()) ?? null,
      projectTitle: project?.title ?? null,
      inngestRunId: job.inngestRunId ?? null,
      idempotencyKey: job.idempotencyKey,
      wasStuck: wasStuckJob(job),
      retryable: adminRetryableNow(job, project, post, limits.planRequestsPerProject),
      scheduledFor: scheduledForOf(job, post),
    };
  });
}

/**
 * Runs the stuck-job rule (`settle`, from the web app) on the active jobs that have not moved for 10 minutes
 * (at most 50, oldest first). A settle that fails is logged and skipped: the list still opens.
 */
export async function settleQuietJobs(db: Db, settle: (job: JobDocument) => Promise<unknown>, now: Date = new Date(), log: (message: string) => void = console.warn): Promise<number> {
  const quiet = await jobs(db)
    .find(quietJobsFilter(new Date(now.getTime() - ADMIN_STUCK_AFTER_MS)), { sort: { updatedAt: 1 }, limit: ADMIN_SETTLE_MAX })
    .toArray();
  for (const job of quiet) {
    try {
      await settle(job);
    } catch (error) {
      log(`Admin jobs: the stuck-job check of job ${job._id.toHexString()} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return quiet.length;
}

/** I8: the list (the first page after the stuck-job check; later pages only read). */
export async function listAdminJobs(
  db: Db,
  input: { filter?: AdminJobFilter; type?: JobType | null; limit?: number; cursor?: string | null; now?: Date },
  settle?: (job: JobDocument) => Promise<unknown>,
): Promise<{ items: AdminJobResource[]; nextCursor: string | null }> {
  const now = input.now ?? new Date();
  const filterName = input.filter ?? "failed";
  const limit = input.limit ?? ADMIN_PAGE.defaultLimit;
  if (settle && !input.cursor) await settleQuietJobs(db, settle, now);
  const filterKey = `${filterName}|${input.type ?? ""}`;
  const filter: Document = filterName === "stuck" ? quietJobsFilter(new Date(now.getTime() - ADMIN_STUCK_AFTER_MS)) : filterName === "failed" ? { state: "failed" } : {};
  if (input.type) filter.type = input.type;
  const query: Document = input.cursor ? { $and: [filter, afterCursor("updatedAt", decodeAdminCursor(input.cursor, "jobs", filterKey))] } : filter;
  const docs = await jobs(db).find(query, { sort: { updatedAt: -1, _id: -1 }, limit: limit + 1 }).toArray();
  const page = docs.slice(0, limit);
  const last = page[page.length - 1];
  return { items: await toAdminJobs(db, page), nextCursor: docs.length > limit && last ? encodeAdminCursor("jobs", filterKey, last.updatedAt, last._id) : null };
}

/** A scheduled post's publish job waiting for its time → the post's time (ISO); else null. */
export function scheduledForOf(job: Pick<JobDocument, "type" | "state">, post: Pick<PostDocument, "scheduledAt"> | null): string | null {
  return job.type === "publish" && job.state === "queued" && post?.scheduledAt ? post.scheduledAt.toISOString() : null;
}

/** One I8 row from what the caller already read (I9's answer: built inside its transaction, no reads). */
export function toAdminJobResource(job: JobDocument, extras: { ownerEmail: string | null; projectTitle: string | null; retryable?: boolean }): AdminJobResource {
  return {
    ...toJobResource(job),
    ownerId: job.ownerId.toHexString(),
    ownerEmail: extras.ownerEmail,
    projectTitle: extras.projectTitle,
    inngestRunId: job.inngestRunId ?? null,
    idempotencyKey: job.idempotencyKey,
    wasStuck: wasStuckJob(job),
    retryable: extras.retryable ?? false,
    // I9 restarts a failed job: it runs now, never "scheduled".
    scheduledFor: null,
  };
}

/** The creator a job belongs to: email, status and timezone (a missing or unknown one → India time). Null when the account is gone. */
export async function adminJobOwner(db: Db, job: Pick<JobDocument, "ownerId">): Promise<{ email: string; status: string; timezone: string } | null> {
  const user = await db.collection<{ _id: ObjectId; email: string; status?: string; timezone?: unknown }>(USER_COLLECTION).findOne({ _id: job.ownerId }, { projection: { email: 1, status: 1, timezone: 1 } });
  if (!user) return null;
  const timezone = typeof user.timezone === "string" && isValidTimezone(user.timezone) ? user.timezone : DEFAULT_TIMEZONE;
  return { email: user.email, status: user.status ?? "active", timezone };
}

/** I9: the audit row `admin.job_retried`, written inside the retry's own transaction. */
export function adminJobRetriedAudit(db: Db, adminId: string, now: Date = new Date()): RetryHook {
  return async (session, job) => {
    await db.collection(AUDIT_LOGS_COLLECTION).insertOne(
      {
        schemaVersion: 1,
        actorId: new ObjectId(adminId),
        action: "admin.job_retried",
        subject: { type: "job", id: job._id },
        data: { ownerId: job.ownerId, projectId: job.projectId, jobType: job.type, attempt: job.attempt },
        at: now,
      },
      { session },
    );
  };
}

/** I9's first read: the job by id (any owner). 404 for a malformed or missing id. */
export async function getAdminJob(db: Db, jobId: string): Promise<JobDocument> {
  const id = toObjectId(jobId, "We couldn't find this job.");
  const job = await jobs(db).findOne({ _id: id });
  if (!job) throw new AdminActionError("NOT_FOUND", "We couldn't find this job.");
  return job;
}
