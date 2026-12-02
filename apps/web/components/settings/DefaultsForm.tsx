"use client";

import { ENABLED_LANGUAGES, LANGUAGE_NAMES, LANGUAGES, enabledLanguageOr } from "@bytereel/db/languages";
import type { VoicePresetId } from "@bytereel/db/voices";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { apiSend } from "@/components/storyboard/client";
import { VoicePicker } from "@/components/project/VoicePicker";
import { useVoicePreview } from "@/components/project/useVoicePreview";
import { Button, ChoiceChips, Input } from "@/components/ui";
import type { Language, VoiceGender } from "@/lib/auth/session";
import { SettingsCard } from "./SettingsCard";

// Settings → Your defaults (F33; B2 PATCH /api/v1/me). Name (1–80), language (only the languages that are
// switched on, ENABLED_LANGUAGES: today English, with "Hindi and Hinglish are coming soon."), voice
// (the ① Idea voice chips with ▶ samples), time zone shown read-only (India time; the app shows every
// time in IST, founder 2026-11-29). "Save changes" is the page's one primary button. The ① Idea
// screen starts with these values.

const NAME_MAX = 80;

/** "Hindi and Hinglish are coming soon." for the languages that are switched off; null when all are on. */
export function comingSoonNote(enabled: readonly Language[] = ENABLED_LANGUAGES): string | null {
  const off = LANGUAGES.filter((l) => !enabled.includes(l)).map((l) => LANGUAGE_NAMES[l]);
  if (off.length === 0) return null;
  const list = off.length === 1 ? off[0] : `${off.slice(0, -1).join(", ")} and ${off[off.length - 1]}`;
  return `${list} ${off.length === 1 ? "is" : "are"} coming soon.`;
}

export function DefaultsForm({
  name: savedName,
  defaultLanguage,
  defaultVoiceGender,
  samplePresets,
}: {
  name: string;
  defaultLanguage: Language;
  defaultVoiceGender: VoiceGender;
  samplePresets: readonly VoicePresetId[];
}) {
  const router = useRouter();
  const preview = useVoicePreview();
  const [name, setName] = useState(savedName);
  const [language, setLanguage] = useState<Language>(enabledLanguageOr(defaultLanguage));
  const [voiceGender, setVoiceGender] = useState<VoiceGender>(defaultVoiceGender);
  const [nameError, setNameError] = useState<string | null>(null);
  const [result, setResult] = useState<{ tone: "success" | "problem"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const note = comingSoonNote();

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setResult(null);
    const trimmed = name.normalize("NFC").trim();
    if (trimmed.length < 1 || trimmed.length > NAME_MAX) return setNameError(`Enter your name (up to ${NAME_MAX} characters).`);
    setNameError(null);
    setBusy(true);
    preview.stop();
    const answer = await apiSend("PATCH", "/api/v1/me", { name: trimmed, defaultLanguage: language, defaultVoiceGender: voiceGender });
    setBusy(false);
    if (!answer.ok) {
      const nameIssue = (answer.details?.issues as { path?: string }[] | undefined)?.some((i) => i.path === "name");
      if (nameIssue) return setNameError(`Enter your name (up to ${NAME_MAX} characters).`);
      return setResult({ tone: "problem", text: answer.message });
    }
    setName(trimmed);
    setResult({ tone: "success", text: "Saved. New videos start with these settings." });
    // The top bar shows the name: read the page again on the server.
    router.refresh();
  }

  return (
    <SettingsCard title="Your defaults" testId="settings-defaults">
      <form onSubmit={(e) => void onSubmit(e)} noValidate className="flex flex-col gap-5">
        <Input
          id="settings-name"
          label="Name"
          value={name}
          maxLength={NAME_MAX + 20}
          autoComplete="name"
          onChange={(e) => setName(e.target.value)}
          {...(nameError ? { error: nameError } : {})}
        />
        <div>
          <ChoiceChips
            label="Language"
            options={ENABLED_LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_NAMES[l] }))}
            value={language}
            onChange={setLanguage}
            disabled={busy}
          />
          {note && <p className="mt-2 text-[13px] text-muted">{note}</p>}
        </div>
        <VoicePicker language={language} value={voiceGender} onChange={setVoiceGender} preview={preview} samplePresets={samplePresets} disabled={busy} />
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium text-text" id="settings-timezone-label">
            Time zone
          </p>
          <p aria-labelledby="settings-timezone-label" className="min-h-12 rounded-2xl border border-line bg-surface-2 px-4 py-3 text-[15px] text-muted" data-testid="settings-timezone">
            India time (IST)
          </p>
          <p className="text-[13px] text-muted">All times in the app are shown in India time.</p>
        </div>
        {result && (
          <p role={result.tone === "problem" ? "alert" : "status"} data-testid="defaults-result" className={result.tone === "problem" ? "text-sm text-danger" : "text-sm text-success"}>
            {result.text}
          </p>
        )}
        <div>
          <Button type="submit" disabled={busy} data-testid="defaults-save">
            {busy ? "Saving…" : "Save changes"}
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}
