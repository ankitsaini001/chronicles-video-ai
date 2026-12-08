import { allowedActionsFor, currentStepOf, displayStateOf, getDb, IDEA_LIMITS, isLanguageEnabled, LANGUAGE_NAMES, readDbConfig, USAGE_LIMITS } from "@bytereel/db";
// F36: the AI requests per project come from Admin → Settings (loadProjectWithJobs reads them; USAGE_LIMITS is the default).
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ProjectStepper } from "@/components/app/ProjectStepper";
import { PlanJobPanel } from "@/components/project/PlanJobPanel";
import { Button } from "@/components/ui";
import { requireUser } from "@/lib/auth/session";
import { loadProjectWithJobs } from "@/lib/plan/jobs";

// The project page (F12, F15, F16): where "Create storyboard" lands, and the project's address.
// - `planning`: "Writing storyboard…" with the job's progress (polled every 2 s, PlanJobPanel).
// - `plan_failed`: the plain error, Try again and Edit idea.
// - a storyboard exists (`currentStep` storyboard): sends you to /projects/[id]/storyboard (F16).
// - the video step (making it, failed, ready): sends you to /projects/[id]/video (F23).
// - the publish step (publishing, published, a failed post): /projects/[id]/publish (F30). An
//   archived project stays here (read-only note), so the two pages never send each other back.
// Leaving and coming back keeps the progress: the job runs on the server (Inngest) and this page
// reads it again. Only the owner sees it: another user's project, a missing one and a malformed id
// all get the same 404 page, so nobody can tell whether a project exists (ARCHITECTURE §10.3).
// A Hindi/Hinglish project (switched off, packages/db/src/languages.ts) has no Try again / Edit
// idea, only a note. An archived project (F21) still opens from a saved link, on the step it was on, read-only: no
// Try again / Edit idea, and a note that it is archived.

export const metadata: Metadata = { title: "Your project" };

const LANGUAGE_LABELS = {
  en: <>English</>,
  hi: (
    <>
      <span lang="hi">हिंदी</span> Hindi
    </>
  ),
  hinglish: <>Hinglish</>,
} as const;

const VOICE_LABELS = { female: "Female voice", male: "Male voice" } as const;

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(settings.problems.join(" "));
  const db = getDb(settings.config);
  const loaded = await loadProjectWithJobs(db, user.id, id);
  if (!loaded) notFound();
  const { project, activeJob, latestPlanJob } = loaded;
  const step = currentStepOf(displayStateOf(project));
  if (step === "storyboard") redirect(`/projects/${project._id.toHexString()}/storyboard`);
  // F23: the video step has its own page (Making video, failed, ready).
  const shown = displayStateOf(project);
  if (shown === "generating" || shown === "generate_failed" || shown === "video_ready") redirect(`/projects/${project._id.toHexString()}/video`);
  if (step === "publish" && project.state !== "archived") redirect(`/projects/${project._id.toHexString()}/publish`);
  const jobState = project.state === "planning" || project.state === "plan_failed" ? project.state : null;
  const archived = project.state === "archived";

  const eyebrow = archived
    ? "Archived"
    : project.state === "planning"
      ? "Writing storyboard"
      : project.state === "plan_failed"
        ? "Storyboard not ready"
        : "Idea saved";

  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col">
      <div className="relative mb-6 flex flex-col items-center gap-4 sm:mb-8 sm:flex-row sm:justify-center">
        <Link href="/dashboard" className="self-start text-xs font-medium text-muted transition-colors hover:text-text sm:absolute sm:left-0 sm:self-center">
          ← My videos
        </Link>
        <ProjectStepper current={step} />
      </div>
      <section aria-labelledby="project-title" className="rounded-2xl border border-line bg-surface p-5 shadow-card sm:p-10">
        <p className={`mb-2 font-mono text-xs uppercase tracking-wider ${archived ? "text-muted" : project.state === "plan_failed" ? "text-danger" : "text-success"}`}>{eyebrow}</p>
        <h1 id="project-title" className="mb-6 font-display text-2xl font-bold tracking-tight break-words text-text sm:text-[28px]">
          {project.title}
        </h1>

        {jobState && (
          <div className="mb-8">
            <PlanJobPanel
              // Keyed by state only: saving an edited idea (new stateVersion) must not reset the panel
              // and wipe an error shown after a refused Try again.
              key={project.state}
              projectId={project._id.toHexString()}
              state={jobState}
              stateVersion={project.stateVersion}
              jobId={latestPlanJob ? latestPlanJob._id.toHexString() : null}
              progress={activeJob ? { percent: activeJob.progress.percent, message: activeJob.progress.message } : null}
              lastError={project.lastError ? { code: project.lastError.code, message: project.lastError.message } : null}
              allowedActions={allowedActionsFor(project, latestPlanJob, undefined, { planRequestLimit: loaded.planRequestLimit ?? USAGE_LIMITS.planRequestsPerProject })}
              requestsUsedUp={project.planRequestCount >= (loaded.planRequestLimit ?? USAGE_LIMITS.planRequestsPerProject)}
              queuedAt={activeJob ? activeJob.queuedAt.toISOString() : null}
              idea={{ text: project.input.text, ...IDEA_LIMITS[project.input.type] }}
              unavailableNote={
                isLanguageEnabled(project.language) ? null : `${LANGUAGE_NAMES[project.language]} storyboards can't be made right now. Start a new project in English.`
              }
            />
          </div>
        )}

        <dl className="mb-8 flex flex-col gap-5">
          <div>
            <dt className="mb-1.5 font-mono text-xs uppercase tracking-wider text-muted">Your idea</dt>
            <dd className="max-h-80 overflow-y-auto rounded-2xl border border-line bg-surface-2 p-4 text-base leading-relaxed break-words whitespace-pre-wrap text-text">
              {project.input.text}
            </dd>
          </div>
          <div className="flex flex-wrap gap-x-10 gap-y-5">
            <div>
              <dt className="mb-1.5 font-mono text-xs uppercase tracking-wider text-muted">Language</dt>
              <dd className="text-text">{LANGUAGE_LABELS[project.language]}</dd>
            </div>
            <div>
              <dt className="mb-1.5 font-mono text-xs uppercase tracking-wider text-muted">Voice</dt>
              <dd className="text-text">{VOICE_LABELS[project.voiceGender]}</dd>
            </div>
          </div>
        </dl>

        {archived && (
          <p className="mb-8 rounded-2xl border border-line bg-surface-2 px-4 py-3 text-sm text-text">
            This video is archived. It no longer shows in My videos and can&apos;t be changed.
          </p>
        )}
        {project.state === "draft" && (
          <p className="mb-8 rounded-2xl border border-line bg-progress-bg px-4 py-3 text-sm text-text">
            This idea was saved before storyboards could be made. To get a storyboard, create a new project with it.
          </p>
        )}
        {!jobState && (
          <Button href={project.state === "draft" ? "/projects/new" : "/dashboard"} variant="secondary">
            {project.state === "draft" ? "Start a new project" : "Back to My videos"}
          </Button>
        )}
      </section>
    </div>
  );
}
