"use client";

import { isLanguageEnabled, LANGUAGE_NAMES as LANGUAGE_WORDS } from "@bytereel/db/languages";
import { VOICE_TEXT_LANG, type VoiceLanguage, type VoicePresetId } from "@bytereel/db/voices";
import type { PlanVersionResource, ProjectResource, RevisionResource } from "@bytereel/db";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { PausedOr } from "@/components/app/PausedBox";
import { Button, cn } from "@/components/ui";
import { pausedText } from "@/lib/paused-messages";
import { sceneNotes, sceneNumber, type SceneLike } from "@/lib/storyboard/view";
import { approveLabel } from "@/lib/video/new-video";
import { ChangesPanel } from "./ChangesPanel";
import { apiSend, CLIENT_MESSAGES, newIdempotencyKey } from "./client";
import { NarrationEditor } from "./NarrationEditor";
import { Note } from "./Note";
import { SceneCard } from "./SceneCard";
import { VersionMenu } from "./VersionMenu";
import { VoiceMenu } from "./VoiceMenu";

// ② Review storyboard (F16–F20, F23; Stitch "Step 2 Storyboard"): the title strip (title, language,
// voice, about N seconds, scene count), "Version N ▾" and Undo (F17), the scene cards with inline
// narration editing (F17), the notes for the whole storyboard and the bottom bar.
// The data is the C3 project and the D2 current version, read by the server page. After any change
// the page re-reads it (router.refresh). The inner part is keyed by version and stateVersion, so
// the screen then starts fresh (editors and menus close). What must survive that reload lives
// outside it: the status line (`notice`, aria-live: "Saved as version 4"), the error box
// (`problem`) and where keyboard focus goes back to (`focusTarget`: the scene's Edit button after
// a save or cancel, the Version button after an undo or restore, the voice chip after a switch).
// Every change sends the stateVersion this page was loaded with: another tab's change → "refresh".
// F26: when the project already has a video and this version isn't approved, the page notes what
// the new video costs (`newVideoNote`, worked out on the server), the button reads "Approve & make
// new video", and "Back to video" shows the current (older) video.
// F27: when a limit would refuse the video right now (no videos left today, not enough voice
// characters, the app's monthly voice used up), a note says why and when it resets, and Approve /
// Generate video is greyed out with a short reason next to it (worked out on the server with the
// same functions D8 uses; D8 still checks everything).
// F36 QA N1: while new work is paused the reason is amber, not red ("Video generation is paused for today"
// in the amber paused box above the scenes); under maintenance the banner already says it, so the page adds
// only the short reason by the greyed-out button (the banner + one line, never three times). A refusal on a
// click that is a pause also shows in the amber box.

export type StoryboardScreenProps = {
  project: ProjectResource;
  version: PlanVersionResource;
  /** Change requests on the storyboard, oldest first (D6). */
  revisions: RevisionResource[];
  /** The newest storyboard change request's job, when it failed (its message; Try again when `canRetry`). */
  failedChange: { id: string; message: string; canRetry: boolean } | null;
  /** The project used all its AI requests (`requestLimit`, Admin → Settings). */
  requestsUsedUp: boolean;
  requestLimit: number;
  /** Voices with a recorded ▶ sample (F13). */
  samplePresets: VoicePresetId[];
  /** F26: what a new video of this version would record (null when there is no video yet or nothing to approve). */
  newVideoNote?: string | null;
  /** F27: the limit that would refuse approving now (the full sentence, and the short reason by the button), or null. */
  approveLimit?: { message: string; short: string; paused?: "maintenance" | "today" } | null;
};

const LANGUAGE_NAMES: Record<VoiceLanguage, { text: string; lang?: string; english?: string }> = {
  en: { text: "English" },
  hi: { text: "हिंदी", lang: "hi", english: "Hindi" },
  hinglish: { text: "Hinglish" },
};

const chip = "inline-flex min-h-8 items-center gap-1.5 rounded-full border border-line bg-surface-2 px-3 py-1 text-xs font-medium text-text";

export function StoryboardScreen(props: StoryboardScreenProps) {
  const [notice, setNotice] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  return (
    <>
      <p role="status" aria-live="polite" className="sr-only">
        {notice}
      </p>
      <Body
        key={`${props.version.id}:${props.project.stateVersion}`}
        {...props}
        announce={setNotice}
        problem={problem}
        setProblem={setProblem}
        focusTarget={focusTarget}
        setFocusTarget={setFocusTarget}
      />
    </>
  );
}

type Problem = { message: string; stale: boolean };

type BodyProps = StoryboardScreenProps & {
  announce: (text: string) => void;
  problem: Problem | null;
  setProblem: (problem: Problem | null) => void;
  focusTarget: string | null;
  setFocusTarget: (target: string | null) => void;
};

/** Focus the element marked data-focus="target" (or the Version button when that one is disabled). */
function focusMarked(target: string): void {
  const find = (name: string) => document.querySelector<HTMLElement>(`[data-focus="${CSS.escape(name)}"]:not([disabled])`);
  (find(target) ?? find("version"))?.focus();
}

function Body({ project, version, revisions, failedChange, requestsUsedUp, requestLimit, samplePresets, newVideoNote, approveLimit, announce, problem, setProblem, focusTarget, setFocusTarget }: BodyProps) {
  const router = useRouter();
  const language = project.language as VoiceLanguage;
  const lang = VOICE_TEXT_LANG[language];
  const textLang = language === "en" ? undefined : lang;
  const plan = version.plan as unknown as { scenes: SceneLike[]; warnings?: { sceneId: string | null; message: string }[] };
  const notes = sceneNotes(plan, version.validation);
  const seconds = Math.round(version.stats.estimatedSeconds);
  const languageName = LANGUAGE_NAMES[language];
  const changed = new Set(version.changedSceneIds);
  const canEdit = project.allowedActions.includes("edit_storyboard");
  // Language switch (packages/db/src/languages.ts): a Hindi/Hinglish storyboard stays viewable and
  // editable by hand, but has no voice switch (no voice exists yet) and no AI changes.
  const languageOn = isLanguageEnabled(language);

  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Give focus back after the reload (or after Cancel), then forget the target.
  useEffect(() => {
    if (!focusTarget) return;
    focusMarked(focusTarget);
    setFocusTarget(null);
  }, [focusTarget, setFocusTarget]);

  function fail(answer: { code: string; message: string; details?: Record<string, unknown> | undefined }) {
    setBusy(false);
    // F36: Approve while new work is paused (maintenance mode, the app's daily limit): the storyboard is saved.
    const paused = pausedText(answer, "storyboard");
    setProblem({ message: answer.code === "STALE_VERSION" ? CLIENT_MESSAGES.STALE : (paused ?? answer.message), stale: answer.code === "STALE_VERSION" });
  }

  /** D3: the changed blocks of one scene, saved as ONE new version (all or nothing). */
  async function saveNarration(sceneId: string, blocks: { id: string; text: string }[]) {
    setBusy(true);
    setProblem(null);
    const scene = plan.scenes.find((s) => s.id === sceneId);
    const answer = await apiSend<{ id: string; versionNumber: number }>("POST", `/api/v1/projects/${project.id}/narration-edits`, {
      basePlanVersionId: version.id,
      sceneId,
      blocks: blocks.map((block) => {
        const original = scene?.narration.find((n) => n.id === block.id);
        // A new text replaces the old pronunciation/caption forms, so the new words are spoken and shown.
        return { narrationId: block.id, text: block.text, ...(original?.speech ? { speech: null } : {}), ...(original?.display ? { display: null } : {}) };
      }),
      expectedStateVersion: project.stateVersion,
    });
    // Nothing was saved: the editor stays open with the text, and the error is shown.
    if (!answer.ok) return fail(answer);
    announce(`Saved as version ${answer.json.versionNumber}.`);
    setFocusTarget(`edit:${sceneId}`);
    router.refresh();
  }

  /** D7: Undo (the parent version) or restore an older one. */
  async function restore(target: { id: string; versionNumber: number | null }) {
    setBusy(true);
    setProblem(null);
    const answer = await apiSend("POST", `/api/v1/projects/${project.id}/plan-versions/${target.id}/restore`, { expectedStateVersion: project.stateVersion });
    if (!answer.ok) return fail(answer);
    announce(target.versionNumber ? `Restored version ${target.versionNumber}.` : "Undone: the previous version is back.");
    setFocusTarget("version");
    router.refresh();
  }

  /** D4: switch the voice (a new version). */
  async function switchVoice(gender: "female" | "male") {
    setBusy(true);
    setProblem(null);
    const answer = await apiSend<{ versionNumber: number }>("POST", `/api/v1/projects/${project.id}/voice`, {
      basePlanVersionId: version.id,
      voiceGender: gender,
      expectedStateVersion: project.stateVersion,
    });
    if (!answer.ok) return fail(answer);
    announce(`Voice changed. Saved as version ${answer.json.versionNumber}.`);
    setFocusTarget("voice");
    router.refresh();
  }

  /**
   * D8: approve this exact version (id + plan hash) and start the video (F23). The same call is the
   * "Generate video" button for a version that is already approved but has no video job.
   * Then straight to ③ Video ("Making your video", or the existing video when this version has one).
   */
  const approveKey = useRef<string | null>(null);
  const [approving, setApproving] = useState(false);
  async function approve() {
    setBusy(true);
    setApproving(true);
    setProblem(null);
    approveKey.current ??= newIdempotencyKey();
    const answer = await apiSend("POST", `/api/v1/projects/${project.id}/storyboard-approval`, { planVersionId: version.id, planHash: version.planHash, expectedStateVersion: project.stateVersion }, { "Idempotency-Key": approveKey.current });
    if (!answer.ok) {
      if (answer.status >= 400 && answer.status < 500 && answer.code !== "IDEMPOTENCY_IN_PROGRESS") approveKey.current = null;
      setApproving(false);
      if (answer.code === "APPROVAL_STALE") {
        setBusy(false);
        return setProblem({ message: answer.message, stale: true });
      }
      return fail(answer);
    }
    announce(`Storyboard approved (version ${version.versionNumber}). Making your video.`);
    router.push(`/projects/${project.id}/video`);
  }

  const locked = busy || !canEdit;
  const approved = project.approvedPlanVersionId === version.id;
  const changeRunning = project.activeJob !== null;
  const limited = Boolean(approveLimit);
  const canApprove = project.allowedActions.includes("approve_storyboard") && version.valid && !busy && editing === null && !limited;
  const canGenerate = approved && project.allowedActions.includes("generate_video") && version.valid && !busy && editing === null && !limited;
  // F27: the button points screen readers to the full reason (the note above the scenes). F36 QA N1: under
  // maintenance there is no note (the banner says it), so the short reason itself is that description.
  const pausedFor = approveLimit?.paused;
  const limitReason = approveLimit ? (
    <p id={pausedFor === "maintenance" ? "approve-limit" : undefined} className={cn("text-xs", pausedFor ? "text-warning" : "text-danger")}>
      {approveLimit.short}
    </p>
  ) : null;
  // F23: the video job stopped because the storyboard must change (too long/short, unclear wording).
  const needsChange = project.lastError?.code === "NEEDS_INPUT" ? project.lastError.message : null;
  // F23 (founder decision 5): an older video stays the project's video until a new one is made.
  const hasOlderVideo = project.currentRenderId !== null && project.state === "storyboard_ready";
  const hasVideo = project.currentRenderId !== null;

  return (
    <div className="flex flex-col">
      <header className="flex flex-col gap-4 border-b border-line pb-6 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 flex-col gap-3">
          <h1 lang={textLang} className="font-display text-2xl font-bold tracking-tight break-words text-text lg:text-[26px]">
            {project.title}
          </h1>
          <ul aria-label="About this storyboard" className="flex flex-wrap items-center gap-2">
            <li className={chip}>
              <span lang={languageName.lang}>{languageName.text}</span>
              {languageName.english && <span className="text-muted">{languageName.english}</span>}
            </li>
            {languageOn && (
              <li>
                <VoiceMenu language={language} current={project.voiceGender} samplePresets={samplePresets} disabled={locked || editing !== null} onChoose={(g) => void switchVoice(g)} />
              </li>
            )}
            <li className={`${chip} font-mono`}>
              <span aria-hidden="true">≈ {seconds}s</span>
              <span className="sr-only">about {seconds} seconds</span>
            </li>
            <li className={`${chip} font-mono`}>{version.stats.sceneCount} scenes</li>
          </ul>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          <VersionMenu projectId={project.id} versionNumber={version.versionNumber} disabled={locked} onRestore={(v) => void restore(v)} />
          <button
            type="button"
            disabled={locked || !version.parentVersionId}
            onClick={() => version.parentVersionId && void restore({ id: version.parentVersionId, versionNumber: null })}
            className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-full border border-line px-3.5 py-1.5 text-xs font-medium text-text transition hover:border-amber/40 hover:bg-surface-2 disabled:pointer-events-none disabled:opacity-50"
          >
            <span aria-hidden="true">↶</span> Undo
          </button>
        </div>
      </header>

      {problem && (
        <PausedOr
          text={problem.message}
          role="alert"
          className="mt-4"
          fallback={
            <div role="alert" className="mt-4 flex flex-wrap items-center gap-3 rounded-2xl border border-danger/40 bg-danger-bg px-4 py-3 text-sm text-text">
              <span className="min-w-0 flex-1">{problem.message}</span>
              {problem.stale && (
                <button
                  type="button"
                  onClick={() => {
                    setProblem(null);
                    router.refresh();
                  }}
                  className="cursor-pointer rounded-full border border-line px-3 py-1 text-xs font-medium hover:border-amber/40"
                >
                  Refresh
                </button>
              )}
            </div>
          }
        />
      )}

      {(needsChange || hasOlderVideo || newVideoNote || (approveLimit && pausedFor !== "maintenance")) && (
        <div className="mt-4 flex flex-col gap-2">
          {needsChange && (
            <Note tone="problem">
              We couldn&apos;t make the video yet. {needsChange}
            </Note>
          )}
          {hasOlderVideo && <Note tone="warning">Your earlier video (made from an older version) is kept until you make a new one.</Note>}
          {newVideoNote && <Note tone="warning">{newVideoNote}</Note>}
          {approveLimit && pausedFor !== "maintenance" && (
            <PausedOr
              text={approveLimit.message}
              id="approve-limit"
              testId="approve-paused"
              fallback={
                <Note tone="problem" id="approve-limit" label="Can't approve now: ">
                  {approveLimit.message}
                </Note>
              }
            />
          )}
        </div>
      )}

      <div className="grid grid-cols-1 gap-8 pt-6 lg:grid-cols-12">
      <div className="flex min-w-0 flex-col gap-4 lg:col-span-8">
        {(notes.general.problems.length > 0 || notes.general.warnings.length > 0) && (
          <div className="flex flex-col gap-2">
            {[...notes.general.problems.map((n) => ["problem", n] as const), ...notes.general.warnings.map((n) => ["warning", n] as const)].map(([tone, n]) => (
              <Note key={`${tone}:${n.text}`} tone={tone}>
                <span lang={n.fromPlan ? textLang : undefined}>{n.text}</span>
              </Note>
            ))}
          </div>
        )}
        <ol aria-label="Scenes" className="flex flex-col gap-4">
          {plan.scenes.map((scene, index) => (
            <li key={scene.id}>
              <SceneCard
                index={index}
                scene={scene}
                lang={lang}
                changed={changed.has(scene.id)}
                notes={notes.byScene.get(scene.id)}
                action={
                  canEdit && editing !== scene.id ? (
                    <button
                      type="button"
                      data-focus={`edit:${scene.id}`}
                      disabled={busy || editing !== null}
                      onClick={() => setEditing(scene.id)}
                      className="inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-xs text-muted transition hover:text-amber disabled:pointer-events-none disabled:opacity-50"
                    >
                      <PencilIcon />
                      Edit<span className="sr-only"> narration of {sceneNumber(index).toLowerCase()}</span>
                    </button>
                  ) : undefined
                }
                editor={
                  editing === scene.id ? (
                    <NarrationEditor
                      sceneLabel={sceneNumber(index).toLowerCase()}
                      blocks={scene.narration}
                      lang={lang}
                      busy={busy}
                      onSave={(blocks) => saveNarration(scene.id, blocks)}
                      onCancel={() => {
                        setEditing(null);
                        setFocusTarget(`edit:${scene.id}`);
                      }}
                    />
                  ) : undefined
                }
              />
            </li>
          ))}
        </ol>
      </div>
      <aside className="min-w-0 lg:col-span-4">
        <div className="lg:sticky lg:top-6">
          <ChangesPanel
            stage="storyboard"
            projectId={project.id}
            baseVersionId={version.id}
            stateVersion={project.stateVersion}
            scenes={plan.scenes}
            revisions={revisions}
            activeJob={project.activeJob}
            failedJob={failedChange}
            canRequest={project.allowedActions.includes("request_revision")}
            canRetry={failedChange?.canRetry === true}
            requestsUsedUp={requestsUsedUp}
            requestLimit={requestLimit}
            unavailableNote={languageOn ? null : `AI changes aren't available for ${LANGUAGE_WORDS[language]} videos right now. You can still edit the narration yourself.`}
            disabled={busy || editing !== null}
            announce={announce}
          />
        </div>
      </aside>
      </div>

      <div className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface px-4 py-3.5 sm:px-8">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p className="hidden font-mono text-xs tracking-wide text-muted sm:block">
            ≈ {seconds}s · {version.stats.sceneCount} scenes · Version {version.versionNumber}
          </p>
          {project.state === "archived" ? (
            <p className="ml-auto text-sm text-muted">Archived. This storyboard is read-only.</p>
          ) : approved ? (
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-3">
              <p className="inline-flex items-center gap-2 rounded-full border border-success/40 bg-success-bg px-4 py-2 text-sm font-bold text-success">
                <span aria-hidden="true">✓</span> Approved · Version {version.versionNumber}
              </p>
              {project.allowedActions.includes("generate_video") && limitReason}
              {project.allowedActions.includes("generate_video") && (
                <Button type="button" onClick={() => void approve()} disabled={!canGenerate} aria-describedby={limited ? "approve-limit" : undefined} className="whitespace-nowrap">
                  {approving ? "Starting…" : "Generate video"}
                </Button>
              )}
              {/* F23: opened with "Edit storyboard" from a failed or ready video: the way back to it. */}
              {(project.state === "generate_failed" || project.state === "video_ready") && (
                <Button href={`/projects/${project.id}/video`} variant="secondary" className="whitespace-nowrap">
                  Back to video
                </Button>
              )}
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-center justify-end gap-3 sm:flex-none">
              {!version.valid && <p className="text-xs text-danger">Fix the scenes marked in red first.</p>}
              {version.valid && changeRunning && <p className="text-xs text-muted">Wait for your change to finish.</p>}
              {version.valid && !changeRunning && limitReason}
              {/* F26: the video the project already has (an older version) stays one click away. */}
              {hasVideo && (
                <Button href={`/projects/${project.id}/video`} variant="secondary" className="whitespace-nowrap">
                  Back to video
                </Button>
              )}
              <Button type="button" onClick={() => void approve()} disabled={!canApprove} aria-describedby={limited ? "approve-limit" : undefined} className="whitespace-nowrap">
                {approving ? "Starting…" : approveLabel(hasVideo)}
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function PencilIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="size-3.5">
      <path strokeLinecap="round" strokeLinejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
    </svg>
  );
}
