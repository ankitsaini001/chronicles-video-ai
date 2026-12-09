"use client";

import type { VoicePresetId } from "@bytereel/db/voices";
import { ENABLED_LANGUAGES, enabledLanguageOr } from "@bytereel/db/languages";
import { brainstormIdeaText, cleanIdeaText, fitsBrainstormText, IDEA_MAX_CHARS, IDEA_MIN_CHARS, IDEA_TOPIC_MAX_CHARS, ideaProblem } from "@bytereel/db/idea-text";
import { useRef, useState, type FormEvent } from "react";
import { Button, ChoiceChips, cn, type ChoiceOption } from "@/components/ui";
import type { Usage } from "@/lib/account/me";
import type { Language, VoiceGender } from "@/lib/auth/session";
import { PausedOr } from "@/components/app/PausedBox";
import { pausedText } from "@/lib/paused-messages";
import { createProjectPayload, pickedLanguageHint, type PickedChoice } from "@/lib/project/idea-payload";
import { BrainstormPanel, type PickedIdea } from "./BrainstormPanel";
import { useVoicePreview } from "./useVoicePreview";
import { VoicePicker } from "./VoicePicker";

// ① Idea (Stitch "Step 1 Idea", PRD §6.1, API.md C2). One box for a topic or pasted notes (up to
// 5,000 characters), ✨ Brainstorm with AI (F14, BrainstormPanel), Language chips and Voice choices
// (single choices; each voice has a ▶ sample, F13), one primary button: Create storyboard.
// Picking a brainstorm idea fills the box with "Title. Hook" and the project is then sent as
// `inputType: "brainstorm"` with `brainstormChoice { subject, title, hook }` (API.md C2). The
// creator may still edit the text: it stays a brainstorm idea while it is 3–300 characters; emptied
// or longer than 300, the choice is dropped and it is sent as a normal topic / notes. If the
// Language chip no longer matches the idea's language, it is sent as a plain topic too and a hint
// under the box says so (lib/project/idea-payload.ts).
// The button sends C2 POST /api/v1/projects with an Idempotency-Key. The same key is sent again
// if the click is repeated with the same idea after a network failure, so a lost answer can never
// create the project twice. Success → the project's page.
// The counter, the limits and the topic/notes choice use the server's own cleaning
// (`@bytereel/db/idea-text`: control characters out, NFC, trim), so the numbers always agree.
// There is no hard 5,000 stop in the box: NFC can make a text longer or shorter, so the box only
// stops at a generous safety size and the counter turns red above 5,000.

const MAX_CHARS = IDEA_MAX_CHARS;
/** Only a safety stop for huge pastes; the real limit is checked on the cleaned text. */
const SAFETY_MAX_LENGTH = 4 * IDEA_MAX_CHARS;

// Only the languages switched on (packages/db/src/languages.ts). With just one (English for now),
// the whole Language row is hidden and that language is sent.
const ALL_LANGUAGE_OPTIONS: readonly ChoiceOption<Language>[] = [
  { value: "en", label: "English" },
  {
    value: "hi",
    label: (
      <>
        <span lang="hi">हिंदी</span> Hindi
      </>
    ),
  },
  { value: "hinglish", label: "Hinglish" },
];
const LANGUAGE_OPTIONS = ALL_LANGUAGE_OPTIONS.filter((o) => ENABLED_LANGUAGES.includes(o.value));

const MESSAGES = {
  EMPTY: "Type a topic or paste your notes first.",
  TOO_SHORT: `Please write at least ${IDEA_MIN_CHARS} characters.`,
  TOO_LONG: `Please shorten it to ${IDEA_MAX_CHARS.toLocaleString("en-US")} characters.`,
  OFFLINE: "Couldn't reach the server. Check your internet connection and try again.",
  INTERNAL: "Something went wrong on our side. Please try again.",
} as const;

type IdeaFormProps = {
  defaultLanguage: Language;
  defaultVoiceGender: VoiceGender;
  projectsToday: Usage;
  /** The user's timezone, for the time the daily limit resets. */
  timezone: string;
  /** Presets whose ▶ sample MP3 exists (checked on the server, F13). */
  samplePresets: readonly VoicePresetId[];
};

type ApiErrorBody = { error?: { code?: string; message?: string; details?: { issues?: { path?: string; message?: string }[]; resetsAt?: string; ceiling?: string } } };

/** 32 random hex characters. Works on plain http too (crypto.randomUUID needs https or localhost). */
function newIdempotencyKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function IdeaForm({ defaultLanguage, defaultVoiceGender, projectsToday, timezone, samplePresets }: IdeaFormProps) {
  const [text, setText] = useState("");
  const [language, setLanguage] = useState<Language>(enabledLanguageOr(defaultLanguage));
  const [voiceGender, setVoiceGender] = useState<VoiceGender>(defaultVoiceGender);
  const [textError, setTextError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<PickedIdea | null>(null);
  const [announcement, setAnnouncement] = useState("");
  /** The picked idea as C2 needs it (with its language), or null. */
  const pickedChoice: PickedChoice | null = picked ? { subject: picked.subject, title: picked.idea.title, hook: picked.idea.hook, language: picked.language } : null;
  const textRef = useRef<HTMLTextAreaElement>(null);
  const preview = useVoicePreview();
  /** The key of the last click that got no clear answer, and the request it belonged to. */
  const pendingKey = useRef<{ key: string; request: string } | null>(null);

  const atLimit = projectsToday.used >= projectsToday.limit;

  function showTextError(message: string) {
    setTextError(message);
    textRef.current?.focus();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setFormError(null);
    const idea = cleanIdeaText(text);
    const problem = ideaProblem(idea);
    if (problem === "empty") return showTextError(MESSAGES.EMPTY);
    if (problem === "too_short") return showTextError(MESSAGES.TOO_SHORT);
    if (problem === "too_long") return showTextError(MESSAGES.TOO_LONG);

    const body = JSON.stringify(createProjectPayload({ text: idea, language, voiceGender, picked: pickedChoice }));
    const key = pendingKey.current?.request === body ? pendingKey.current.key : newIdempotencyKey();
    pendingKey.current = { key, request: body };

    preview.stop();
    setBusy(true);
    let response: Response;
    try {
      response = await fetch("/api/v1/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        credentials: "same-origin",
        body,
      });
    } catch {
      // No answer: the project may or may not be saved. Keep the key, so pressing the button
      // again with the same idea gets the saved project instead of a second one.
      setBusy(false);
      setFormError(MESSAGES.OFFLINE);
      return;
    }

    const json = (await response.json().catch(() => ({}))) as ApiErrorBody & { project?: { id?: string } };
    if (response.ok && typeof json.project?.id === "string") {
      window.location.assign(`/projects/${json.project.id}`);
      return;
    }

    setBusy(false);
    const code = json.error?.code ?? "";
    const message = json.error?.message ?? MESSAGES.INTERNAL;
    // A clear answer: the next click is a new request (5xx and "still working" keep the key).
    if (response.status < 500 && code !== "IDEMPOTENCY_IN_PROGRESS") pendingKey.current = null;
    // F36: new work is paused (maintenance mode, the app's daily limit): say so and when to come back.
    const paused = pausedText({ code, message, details: json.error?.details ?? null }, "idea");
    if (paused) return setFormError(paused);

    switch (code) {
      case "UNAUTHENTICATED":
        window.location.assign("/login");
        return;
      case "INVALID_INPUT": {
        const textIssue = json.error?.details?.issues?.find((i) => i.path === "text");
        if (textIssue) return showTextError(idea.length > IDEA_TOPIC_MAX_CHARS ? `Your notes ${textIssue.message}.` : `Your topic ${textIssue.message}.`);
        return setFormError(message);
      }
      // F27: the server's sentence already says when more can be created (in the creator's timezone).
      case "QUOTA_EXCEEDED":
        return setFormError(message);
      default:
        return setFormError(response.status >= 500 ? MESSAGES.INTERNAL : message);
    }
  }

  function onPick({ subject, language: ideaLanguage, idea }: PickedIdea) {
    setText(brainstormIdeaText(idea.title, idea.hook));
    setPicked({ subject, language: ideaLanguage, idea });
    setTextError(null);
    setFormError(null);
    setAnnouncement(`Added to your idea: ${idea.title}`);
  }

  const count = cleanIdeaText(text).length;
  const languageHint = pickedLanguageHint(pickedChoice, language);
  const over = count > MAX_CHARS;

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col">
      <h1 className="mb-6 font-display text-2xl font-bold tracking-tight text-text sm:text-[28px]">
        <label htmlFor="idea-text">What do you want to explain?</label>
      </h1>

      <div
        className={cn(
          "relative rounded-2xl border bg-surface-2 p-4 pb-9 transition-colors focus-within:border-gold-cream",
          textError ? "border-danger" : "border-line",
        )}
      >
        <textarea
          ref={textRef}
          id="idea-text"
          name="text"
          rows={6}
          maxLength={SAFETY_MAX_LENGTH}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (textError) setTextError(null);
            // An emptied (or over 300 characters) box is no longer the picked AI idea.
            if (picked && !fitsBrainstormText(cleanIdeaText(e.target.value))) setPicked(null);
          }}
          disabled={busy}
          aria-invalid={textError ? true : undefined}
          aria-describedby={textError ? "idea-text-help idea-text-error" : "idea-text-help"}
          placeholder="e.g. How UPI payments work"
          className="block w-full resize-y bg-transparent text-base leading-relaxed text-text placeholder:text-muted/60 focus:outline-none disabled:opacity-60"
        />
        <p aria-hidden="true" className={cn("absolute right-4 bottom-3 font-mono text-xs", over ? "text-danger" : count === MAX_CHARS ? "text-warning" : "text-muted")}>
          {count.toLocaleString("en-US")} / {MAX_CHARS.toLocaleString("en-US")}
        </p>
      </div>
      {textError && (
        <p id="idea-text-error" className="mt-2 text-[13px] text-danger">
          {textError}
        </p>
      )}
      <p id="idea-text-help" className="mt-2 mb-5 text-xs text-muted">
        Type a topic, or paste your notes (up to 5,000 characters).
        {count === MAX_CHARS && <span className="text-warning"> You&apos;ve reached the limit.</span>}
        {languageHint && <span className="mt-1 block text-warning">{languageHint}</span>}
        {over && <span className="text-danger"> That&apos;s {(count - MAX_CHARS).toLocaleString("en-US")} too many. Please shorten it.</span>}
      </p>

      <BrainstormPanel language={language} ideaText={text} picked={picked?.idea ?? null} onPick={onPick} timezone={timezone} disabled={busy} />
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {LANGUAGE_OPTIONS.length > 1 && (
        <ChoiceChips
          label="Language"
          options={LANGUAGE_OPTIONS}
          value={language}
          onChange={(next) => {
            // A sample of the old language must not keep playing (F13).
            preview.stop();
            setLanguage(next);
          }}
          disabled={busy}
          className="mb-6"
        />
      )}
      <VoicePicker
        language={language}
        value={voiceGender}
        onChange={setVoiceGender}
        preview={preview}
        samplePresets={samplePresets}
        disabled={busy}
        className="mb-10"
      />

      {/* F36 QA N1: a pause (maintenance, the app's daily limit) in the amber paused box. */}
      {formError && (
        <PausedOr
          text={formError}
          role="alert"
          className="mb-5"
          fallback={
            <div role="alert" className="mb-5 rounded-2xl border border-danger/40 bg-danger-bg px-4 py-3 text-sm text-text">
              {formError}
            </div>
          }
        />
      )}

      <Button type="submit" fullWidth disabled={busy} aria-busy={busy}>
        {busy ? "Saving your idea…" : "Create storyboard"}
      </Button>
      <p className={cn("mt-4 text-center font-mono text-[11px] uppercase tracking-wider", atLimit ? "text-warning" : "text-muted")}>
        Projects today: {projectsToday.used} of {projectsToday.limit}
      </p>
    </form>
  );
}
